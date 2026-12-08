// The Speak review (.docs/design/screens.md, 复习 and Speak, screens 73–80 and 91–92) against
// stand-ins for the review endpoints and a deterministic recorder controller: the meaning, part of
// speech, example audio switcher without leaking text or lemma, session microphone pre-warming and
// lifecycle release, immediate Starting… feedback, hold-to-speak (pointer and keyboard), pointer
// drag-out-to-cancel, local precheck failures, recording playback, direct empty submissions,
// correct/incorrect/complete/invalid verdicts, post-judgment sequential word -> example auto-play
// and auto-advance with silent degradation, manual interruption, and leave/pagehide/sign-out
// cleanup, offline and 503 retries reusing operationId, conflict, deleted card, and closing back.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { takeAudioFocus } from '../../../lib/ui/audio-focus.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import {
  playSpeechSilently,
  setSpeechElementFactory,
  speechQueryKey,
  stopSpeech,
  type SpeechElement,
} from '../../../lib/ui/speech-audio.ts';
import { installFakeAudioSession } from '../../../lib/ui/testing.ts';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import { clearVocabularyReturn, peekVocabularyReturn } from '../../../lib/ui/vocabulary-return.ts';
import {
  errorBody,
  json,
  renderWithCache,
  standIn,
  type Route,
} from '../../vocabulary/ui/testing.tsx';
import {
  cancelSpeakAutoAdvance,
  SPEAK_AUTO_FALLBACK_DELAY_MS,
  SPEAK_AUTO_STEP_DELAY_MS,
} from './speak-auto-advance.ts';
import {
  MIC_ACCESS_ERROR,
  NO_SPEECH_ERROR,
  releaseSpeakMicrophone,
  TOO_SHORT_ERROR,
  type ActiveRecording,
  type RecordedClip,
  type RecordingOutcome,
  type SpeakRecorderController,
  type SpeakRecorderWindow,
} from './speak-recorder.ts';
import {
  countRequests,
  deferredResponse,
  leaveableReviewPage,
  leaveAndSettle,
  MEANING,
  nextRequests,
  nextRoute,
  noQuestionAnswer,
  noResponse,
  questionAnswer,
  resultAnswer,
  reviewPage,
  speakInvalidAnswer,
  speakQuestion,
  speakSubmitRoute,
  speakSubmits,
  spellQuestion,
  submitRoute,
  translateQuestion,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/speak',
  useRouter: () => router,
}));

class FakeSpeech extends EventTarget implements SpeechElement {
  src = '';
  playCalls: string[] = [];
  pauseCount = 0;
  nextPlayError: Error | null = null;

  play(): Promise<void> {
    this.playCalls.push(this.src);
    if (this.src !== '' && this.nextPlayError) {
      const error = this.nextPlayError;
      this.nextPlayError = null;
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCount += 1;
  }
}

function futureExpiry(): string {
  return new Date(Date.now() + 10 * 60 * 1000).toISOString();
}

function playbackRequests(sent: Array<{ path: string; body: unknown }>) {
  return sent.filter((request) => request.path === '/api/media/playback');
}

function lastPlaybackSignal(): AbortSignal | undefined {
  const calls = fetchMock.mock.calls.filter(
    ([input]) => new URL(String(input), window.location.href).pathname === '/api/media/playback',
  );
  return calls[calls.length - 1]?.[1]?.signal ?? undefined;
}

function cardWordUrlRoute(): Route {
  return (request) => {
    if (request.path !== '/api/media/playback') {
      return undefined;
    }
    const body = request.body as { kind?: string; cardId?: string; exampleId?: string } | undefined;
    if (body?.kind === 'card-word') {
      return json(200, {
        data: {
          url: `https://audio.test/word-${body.cardId ?? 'unknown'}.mp3`,
          expiresAt: futureExpiry(),
          durationMs: 1,
        },
      });
    }
    return json(200, {
      data: {
        url: `https://audio.test/ex-${body?.cardId ?? 'unknown'}-${body?.exampleId ?? '1'}.mp3`,
        expiresAt: futureExpiry(),
        durationMs: 1,
      },
    });
  };
}

const fetchMock = vi.spyOn(window, 'fetch');
const recorderGlobal = globalThis as SpeakRecorderWindow;

function makeClip(durationSeconds = 1.8, mimeType = 'audio/webm;codecs=opus'): RecordedClip {
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: mimeType });
  return {
    blob,
    mimeType,
    durationSeconds,
    objectUrl: URL.createObjectURL(blob),
  };
}

function installRecorder(
  ...outcomes: (() => Promise<RecordingOutcome> | RecordingOutcome | Error)[]
) {
  let index = 0;
  let lastAutoStop: ((outcome: RecordingOutcome) => void) | null = null;
  const controller: SpeakRecorderController = {
    start(onAutoStop) {
      lastAutoStop = onAutoStop;
      const factory = outcomes[Math.min(index, outcomes.length - 1)];
      index += 1;
      const result = factory();
      if (result instanceof Error) {
        return Promise.reject(result);
      }
      const active: ActiveRecording = {
        stop: () => Promise.resolve(result),
        cancel() {},
      };
      return Promise.resolve(active);
    },
  };
  recorderGlobal.__vextoSpeakRecorder = controller;
  return {
    triggerAutoStop: (outcome: RecordingOutcome) => lastAutoStop?.(outcome),
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

function restoreDocumentVisibility(): void {
  if (Object.prototype.hasOwnProperty.call(document, 'visibilityState')) {
    Reflect.deleteProperty(document, 'visibilityState');
  }
}

function playbackRoute(url = 'https://audio.test/ex1.mp3'): Route {
  return (request) =>
    request.path === '/api/media/playback'
      ? json(200, { data: { url, expiresAt: '', durationMs: 1 } })
      : undefined;
}

beforeEach(() => {
  fetchMock.mockReset();
  router.replace.mockReset();
  router.back.mockReset();
  clearVocabularyReturn();
  restoreDocumentVisibility();
  releaseSpeakMicrophone();
  recorderGlobal.__vextoSpeakRecorder = {
    start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
  };
});

afterEach(() => {
  cleanup();
  cancelSpeakAutoAdvance({ stopAudio: true });
  stopSpeech();
  releaseSpeakMicrophone();
  delete recorderGlobal.__vextoSpeakRecorder;
  restoreDocumentVisibility();
  act(() => dismissToast());
});

const failingOnce = (failure: () => Response, then: () => Response) => {
  let attempts = 0;
  return () => {
    attempts += 1;
    return attempts === 1 ? failure() : then();
  };
};

async function openSpeak(...routes: Route[]) {
  const sent = standIn(fetchMock, ...routes);
  renderWithCache(reviewPage('speak'));
  await waitFor(() => expect(nextRequests(sent).length).toBeGreaterThan(0));
  return sent;
}

async function openQuestion(...routes: Route[]) {
  const sent = await openSpeak(
    nextRoute(() => questionAnswer(speakQuestion())),
    ...routes,
  );
  await screen.findByText(MEANING);
  return sent;
}

function holdButton() {
  return screen.getByRole('button', {
    name: /Hold to speak|Hold to re-record|Starting…|Recording…|Release to cancel/,
  });
}

async function holdAndRelease() {
  const button = holdButton();
  fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
  await screen.findByText(/Recording… 0:00/);
  fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
}

function formFieldsOf(body: unknown) {
  expect(body).toBeInstanceOf(FormData);
  const form = body as FormData;
  return {
    operationId: form.get('operationId'),
    cardId: form.get('cardId'),
    audio: form.get('audio'),
  };
}

describe('the Speak review', () => {
  it('shows meaning, pos, example audio switcher without leaking text or lemma, and pauses audio', async () => {
    const holder = { pause: vi.fn() };
    takeAudioFocus(holder);

    await openQuestion();

    expect(screen.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    expect(screen.getByText(MEANING)).toBeVisible();
    expect(screen.getByText('adjective')).toBeVisible();
    expect(screen.getByRole('group', { name: 'Example audio' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeVisible();
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeVisible();
    expect(screen.getByText('Round 3')).toBeVisible();
    expect(document.body.textContent).not.toContain('resilient');
    expect(document.body.textContent).not.toContain('A resilient city');
    expect(holder.pause).toHaveBeenCalledOnce();
  });

  it('submits an empty Speak answer directly via Submit click or Enter without toast or confirmation, including after failed local prechecks', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(
      () => ({ ok: false, message: TOO_SHORT_ERROR }),
      () => ({ ok: false, message: NO_SPEECH_ERROR }),
    );
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '空提交一' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '空提交二' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '空提交三' })),
      ),
      speakSubmitRoute(() => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 })),
      cardWordUrlRoute(),
    );

    // 1. Initial unrecorded state: clicking Submit sends empty FormData (no audio field).
    await screen.findByText('空提交一');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByText('Hold the button to record your answer.')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(1);
    const firstForm = speakSubmits(sent)[0].body as FormData;
    expect(firstForm.get('operationId')).toMatch(/^[0-9a-f-]{36}$/);
    expect(firstForm.get('cardId')).toBe('card-1');
    expect(firstForm.has('audio')).toBe(false);
    expect(firstForm.get('audio')).toBeNull();
    expect(Array.from(firstForm.keys())).toEqual(['operationId', 'cardId']);
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));

    // 2. After a too-short local precheck with no prior clip: pressing Enter submits empty answer
    // and clears the inline alert.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('空提交二');
    const button2 = holdButton();
    fireEvent.pointerDown(button2, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(button2, { button: 0, pointerId: 1 });
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(2);
    const secondForm = speakSubmits(sent)[1].body as FormData;
    expect(secondForm.get('cardId')).toBe('card-2');
    expect(secondForm.has('audio')).toBe(false);

    // 3. After a silent local precheck with no prior clip: clicking Submit sends empty answer.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('空提交三');
    const button3 = holdButton();
    fireEvent.pointerDown(button3, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(button3, { button: 0, pointerId: 1 });
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_SPEECH_ERROR);

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(3);
    const thirdForm = speakSubmits(sent)[2].body as FormData;
    expect(thirdForm.get('cardId')).toBe('card-3');
    expect(thirdForm.has('audio')).toBe(false);
  });

  it('reuses operationId on offline/503 Retry for empty Speak submits, switches to fresh operationId after recording, and preserves valid clip after failed re-record', async () => {
    installRecorder(
      () => ({ ok: true, clip: makeClip(1.7) }),
      () => ({ ok: true, clip: makeClip(1.9) }),
      () => ({ ok: false, message: TOO_SHORT_ERROR }),
    );
    let submitStep = 0;
    const responses: Array<() => Response> = [
      () => noResponse(),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ round: 3 }),
      () => resultAnswer({ round: 3 }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '断网空提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '503空提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '503后补录' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '重录失败保留旧录音' })),
      ),
      speakSubmitRoute(() => responses[submitStep++]()),
    );

    // 1. Offline empty submit -> Retry resends empty FormData with same operationId.
    await screen.findByText('断网空提交');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    const [off1, off2] = speakSubmits(sent);
    expect((off1.body as FormData).has('audio')).toBe(false);
    expect((off2.body as FormData).has('audio')).toBe(false);
    expect(formFieldsOf(off2.body).operationId).toBe(formFieldsOf(off1.body).operationId);

    // 2. 503 empty submit -> toast Retry resends empty FormData with same operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('503空提交');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    const [, , err1, err2] = speakSubmits(sent);
    expect((err1.body as FormData).has('audio')).toBe(false);
    expect((err2.body as FormData).has('audio')).toBe(false);
    expect(formFieldsOf(err2.body).operationId).toBe(formFieldsOf(err1.body).operationId);

    // 3. 503 empty submit -> user records a clip -> toast dismissed, new Submit sends audio with fresh operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('503后补录');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    await holdAndRelease();
    expect(await screen.findByText('Recorded · 1.7s')).toBeVisible();
    expect(screen.queryByText("Couldn't save your answer.")).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const emptyThenRecorded = speakSubmits(sent).slice(4, 6);
    expect((emptyThenRecorded[0].body as FormData).has('audio')).toBe(false);
    expect((emptyThenRecorded[1].body as FormData).get('audio')).toBeInstanceOf(File);
    expect(formFieldsOf(emptyThenRecorded[1].body).operationId).not.toBe(
      formFieldsOf(emptyThenRecorded[0].body).operationId,
    );

    // 4. Existing valid clip + failed re-record (too short) preserves valid clip and submits it (not empty).
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('重录失败保留旧录音');
    await holdAndRelease();
    expect(await screen.findByText('Recorded · 1.9s')).toBeVisible();

    const button4 = holdButton();
    fireEvent.pointerDown(button4, { button: 0, pointerId: 2 });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button4, { button: 0, pointerId: 2 });
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);
    expect(screen.getByText('Recorded · 1.9s')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    const preservedSubmit = speakSubmits(sent)[6];
    expect((preservedSubmit.body as FormData).get('audio')).toBeInstanceOf(File);
  });

  it('enters recording state while held, disables example controls and Submit, then shows Recorded bar', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    await openQuestion();

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });

    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(button.querySelector('.record-dot')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();

    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

    expect(await screen.findByRole('button', { name: 'Hold to re-record' })).toBeVisible();
    expect(screen.getByText('Recorded · 1.8s')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
  });

  it('records with keyboard Space hold and preserves the recording when switching examples', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.4) }));
    await openQuestion();

    const button = holdButton();
    fireEvent.keyDown(button, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.keyUp(button, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.4s')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));

    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(screen.getByText('Recorded · 1.4s')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
  });

  it('plays the current example audio by card and example IDs', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion((request) =>
      request.path === '/api/media/playback'
        ? json(200, { data: { url: 'https://audio.test/ex2.mp3', expiresAt: '', durationMs: 1 } })
        : undefined,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));

    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex2.mp3'));
    expect(sent.find((request) => request.path === '/api/media/playback')?.body).toEqual({
      kind: 'card-example',
      cardId: 'card-1',
      exampleId: 'example-2',
    });
  });

  it.each([
    ['microphone denied', () => new Error(MIC_ACCESS_ERROR), MIC_ACCESS_ERROR],
    ['too short', () => ({ ok: false, message: TOO_SHORT_ERROR }) as const, TOO_SHORT_ERROR],
    ['silence', () => ({ ok: false, message: NO_SPEECH_ERROR }) as const, NO_SPEECH_ERROR],
  ])(
    'shows inline alert for local precheck failure (%s) without posting',
    async (_, outcome, text) => {
      installRecorder(outcome);
      const sent = await openQuestion();

      const button = holdButton();
      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(speakSubmits(sent)).toHaveLength(0);
    },
  );

  it('submits a correct recording, locks controls, shows wait and refreshes counts', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
    const fields = formFieldsOf(speakSubmits(sent)[0].body);
    expect(fields.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fields.cardId).toBe('card-1');
    expect(fields.audio).toBeInstanceOf(File);
    expect((fields.audio as File).name).toBe('answer.webm');
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('shows Complete when a correct Speak answer reaches round 7', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 7 })));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Correct · Complete')).toBeVisible();
  });

  it('shows an incorrect answer with the lemma, locks controls and refreshes counts', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const sent = await openQuestion(
      speakSubmitRoute(() => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 })),
    );
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('handles invalid recording without refreshing counts, keeps controls unlocked, and uses fresh operationId after re-record', async () => {
    installRecorder(
      () => ({ ok: true, clip: makeClip(1.2) }),
      () => ({ ok: true, clip: makeClip(1.9) }),
    );
    let call = 0;
    const sent = await openQuestion(
      speakSubmitRoute(() => {
        call += 1;
        return call === 1 ? speakInvalidAnswer() : resultAnswer({ round: 3 });
      }),
    );
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    const warning = await screen.findByText("Couldn't hear a word. Try again.");
    expect(warning.className).toContain('text-warning');
    expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
    expect(countRequests(sent)).toHaveLength(1);

    await holdAndRelease();
    await screen.findByText('Recorded · 1.9s');
    expect(screen.queryByText("Couldn't hear a word. Try again.")).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(first.body).operationId).not.toBe(formFieldsOf(second.body).operationId);
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('locks controls when offline and reuses operationId on Retry', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const sent = await openQuestion(
      speakSubmitRoute(failingOnce(noResponse, () => resultAnswer({ round: 3 }))),
    );

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(second.body).operationId).toBe(formFieldsOf(first.body).operationId);
  });

  it('shows toast with Retry on 503 reusing operationId and keeping recording', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const unavailable = () => json(503, errorBody('UNAVAILABLE', true));
    const sent = await openQuestion(
      speakSubmitRoute(failingOnce(unavailable, () => resultAnswer({ round: 3 }))),
    );

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeEnabled();
    expect(screen.getByText('Recorded · 1.8s')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(second.body).operationId).toBe(formFieldsOf(first.body).operationId);
  });

  it('shows conflict banner with Next on 409 CONFLICT', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    await openQuestion(speakSubmitRoute(() => json(409, errorBody('CONFLICT'))));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
  });

  it('shows deleted toast and fetches next question on 404 NOT_FOUND', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion()),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => json(404, errorBody('NOT_FOUND'))),
    );
    await screen.findByText(MEANING);

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('This word was deleted.')).toBeVisible();
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('closes back to Vocabulary with the focus on the Speak button', async () => {
    await openQuestion();

    await userEvent.click(
      screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
    );

    expect(peekVocabularyReturn()).toEqual({ focus: '[data-review-mode="speak"]' });
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');
  });

  it('keeps the active clip objectUrl when auto-stop and manual release race', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const clip = makeClip(10);
    let resolveStop!: (outcome: RecordingOutcome) => void;
    let triggerAutoStop!: (outcome: RecordingOutcome) => void;
    recorderGlobal.__vextoSpeakRecorder = {
      start(onAutoStop) {
        triggerAutoStop = onAutoStop;
        return Promise.resolve({
          stop: () =>
            new Promise<RecordingOutcome>((resolve) => {
              resolveStop = resolve;
            }),
          cancel() {},
        });
      },
    };
    await openQuestion();

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

    await act(async () => {
      triggerAutoStop({ ok: true, clip });
      resolveStop({ ok: true, clip });
      await Promise.resolve();
    });

    expect(await screen.findByText('Recorded · 10.0s')).toBeVisible();
    expect(revokeSpy).not.toHaveBeenCalledWith(clip.objectUrl);
  });

  it('clears a stale 503 Retry toast and uses a fresh operationId after re-recording', async () => {
    installRecorder(
      () => ({ ok: true, clip: makeClip(1.2) }),
      () => ({ ok: true, clip: makeClip(2.1) }),
    );
    const unavailable = () => json(503, errorBody('UNAVAILABLE', true));
    const sent = await openQuestion(
      speakSubmitRoute(failingOnce(unavailable, () => resultAnswer({ round: 3 }))),
    );

    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    await holdAndRelease();
    expect(await screen.findByText('Recorded · 2.1s')).toBeVisible();
    expect(screen.queryByText("Couldn't save your answer.")).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(second.body).operationId).not.toBe(formFieldsOf(first.body).operationId);
  });

  it('ignores a stale 503 Retry toast while Speak is Starting…', async () => {
    const deferredStart = createDeferred<ActiveRecording>();
    let call = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.2) }),
            cancel() {},
          });
        }
        return deferredStart.promise;
      },
    };
    const unavailable = () => json(503, errorBody('UNAVAILABLE', true));
    const sent = await openQuestion(
      speakSubmitRoute(failingOnce(unavailable, () => resultAnswer({ round: 3 }))),
    );

    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    expect(button).toHaveTextContent('Starting…');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(speakSubmits(sent)).toHaveLength(1);

    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve({ ok: true, clip: makeClip(2.1) }),
        cancel() {},
      });
      await deferredStart.promise;
    });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Recorded · 2.1s')).toBeVisible();
  });

  it('resets Play recording button when Submit is clicked during playback and server returns invalid', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    await openQuestion(speakSubmitRoute(() => speakInvalidAnswer()));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
    expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play your recording' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Stop recording' })).toBeNull();
    playSpy.mockRestore();
    pauseSpy.mockRestore();
  });

  it('prevents default on repeated Space keydown events without starting a second recording', async () => {
    let startCalls = 0;
    const clip = makeClip(1.5);
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip }),
          cancel() {},
        });
      },
    };
    await openQuestion();

    const button = holdButton();
    const first = new KeyboardEvent('keydown', {
      key: ' ',
      repeat: false,
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    await screen.findByText('Recording… 0:00');

    const repeated = new KeyboardEvent('keydown', {
      key: ' ',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(repeated);
    expect(repeated.defaultPrevented).toBe(true);
    expect(startCalls).toBe(1);

    fireEvent.keyUp(button, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();
  });

  it('cancels an in-flight or playing Play example when the user starts pointer Hold to speak and records cleanly', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const warm = vi.fn(() => Promise.resolve());
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      start: () =>
        Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.5) }),
          cancel() {},
        }),
    };
    let resolvePlayback!: (response: Response) => void;
    let playbackCount = 0;
    await openQuestion((request) => {
      if (request.path !== '/api/media/playback') {
        return undefined;
      }
      playbackCount += 1;
      if (playbackCount === 1) {
        return new Promise<Response>((resolve) => {
          resolvePlayback = resolve;
        });
      }
      return json(200, {
        data: {
          url: `https://audio.test/ex-${playbackCount}.mp3`,
          expiresAt: futureExpiry(),
          durationMs: 1,
        },
      });
    });

    // 1. While Play example request is still loading: pointer hold aborts it and records cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(resolvePlayback).toBeDefined());
    const firstSignal = lastPlaybackSignal();

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    expect(firstSignal?.aborted).toBe(true);

    await act(async () => {
      resolvePlayback(
        json(200, { data: { url: 'https://audio.test/ex1.mp3', expiresAt: '', durationMs: 1 } }),
      );
      await Promise.resolve();
    });

    expect(speech.src).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();

    // 2. While Play example is actively playing: pointer hold stops playback and records cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-2.mp3'));
    const pausesBefore = speech.pauseCount;

    fireEvent.pointerDown(holdButton(), { button: 0, pointerId: 2 });
    await screen.findByText('Recording… 0:00');
    expect(speech.pauseCount).toBeGreaterThan(pausesBefore);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warm).not.toHaveBeenCalled();

    fireEvent.pointerUp(holdButton(), { button: 0, pointerId: 2 });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    [
      '503 UNAVAILABLE',
      () => json(503, errorBody('UNAVAILABLE', true)),
      "Couldn't save your answer.",
    ],
    ['404 NOT_FOUND', () => json(404, errorBody('NOT_FOUND')), 'This word was deleted.'],
  ])(
    'suppresses the error toast when a %s submit finishes after leaving',
    async (_, makeResponse, toastText) => {
      installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
      const pending = deferredResponse();
      const sent = standIn(
        fetchMock,
        nextRoute(
          () => questionAnswer(speakQuestion()),
          () => noQuestionAnswer(null),
        ),
        speakSubmitRoute(() => pending.promise),
      );
      renderWithCache(leaveableReviewPage('speak'));
      await screen.findByText(MEANING);

      await holdAndRelease();
      await screen.findByText('Recorded · 1.8s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

      await leaveAndSettle(pending.resolve, makeResponse());

      expect(screen.queryByText(toastText)).toBeNull();
      expect(nextRequests(sent)).toHaveLength(1);
    },
  );

  it('advances Next with Enter after answered or conflict and keeps Enter hold-to-record working without closing on Escape', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.6) }));
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion()),
        () => questionAnswer(speakQuestion({ cardId: 'card-2' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(
        failingOnce(
          () => resultAnswer({ round: 3 }),
          () => json(409, errorBody('CONFLICT')),
        ),
      ),
    );
    await screen.findByText(MEANING);

    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    const button = holdButton();
    button.focus();
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);
    fireEvent.keyUp(button, { key: 'Enter' });
    expect(await screen.findByText('Recorded · 1.6s')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);

    button.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();

    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(nextRequests(sent)).toHaveLength(2));

    await holdAndRelease();
    await screen.findByText('Recorded · 1.6s');
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
  });

  it('triggers Retry with Enter when Speak submit goes offline', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.8) }));
    const sent = await openQuestion(
      speakSubmitRoute(failingOnce(noResponse, () => resultAnswer({ round: 3 }))),
    );

    await holdAndRelease();
    await screen.findByText('Recorded · 1.8s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(second.body).operationId).toBe(formFieldsOf(first.body).operationId);
  });

  it('activates Speak in playback audioSession without auto-warming on mount (empty state and question)', async () => {
    const fakeSession = installFakeAudioSession('play-and-record');
    try {
      const warmEmpty = vi.fn(() => Promise.resolve());
      const releaseEmpty = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm: warmEmpty,
        release: releaseEmpty,
        start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
      };

      await openSpeak(nextRoute(() => noQuestionAnswer(null)));
      expect(await screen.findByText('No reviews due.')).toBeVisible();
      expect(warmEmpty).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      cleanup();
      expect(releaseEmpty).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');

      fakeSession.session.type = 'play-and-record';
      const warm = vi.fn(() => Promise.resolve());
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        release: vi.fn(),
        start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
      };

      await openQuestion();

      expect(warm).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');
      const ready = screen.getByRole('button', { name: 'Hold to speak' });
      expect(ready).toBeEnabled();
      expect(ready).not.toHaveAttribute('aria-busy');
      expect(screen.queryByRole('button', { name: 'Starting…' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Play the full example' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Next example' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
    } finally {
      fakeSession.restore();
    }
  });

  it('suspends mic before Play example, silently warms in background after ended without disabling Hold to speak, and joins in-flight warm smoothly', async () => {
    const fakeSession = installFakeAudioSession('auto');
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    try {
      const pendingWarm = createDeferred();
      const pendingStart = createDeferred<ActiveRecording>();
      const suspend = vi.fn();
      const warm = vi.fn(() => pendingWarm.promise);
      const start = vi.fn(() => pendingStart.promise);
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend,
        release: vi.fn(),
        start,
      };

      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));
      fakeSession.session.type = 'auto';

      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));
      expect(suspend).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(warm).not.toHaveBeenCalled();

      act(() => {
        speech.dispatchEvent(new Event('ended'));
      });

      expect(warm).toHaveBeenCalledTimes(1);
      // Silent background warm-up keeps Hold to speak immediately enabled (never disabled Starting…).
      const button = screen.getByRole('button', { name: 'Hold to speak' });
      expect(button).toBeEnabled();
      expect(button).not.toHaveAttribute('aria-busy');

      // Pressing Hold to speak while background warm-up is still in flight shows Starting… and proceeds.
      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      expect(start).toHaveBeenCalledTimes(1);
      expect(button).toHaveTextContent('Starting…');
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-busy', 'true');

      await act(async () => {
        pendingWarm.resolve();
        pendingStart.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.8) }),
          cancel() {},
        });
        await pendingStart.promise;
      });

      expect(await screen.findByText('Recording… 0:00')).toBeVisible();
      fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
      expect(await screen.findByText('Recorded · 1.8s')).toBeVisible();
    } finally {
      fakeSession.restore();
    }
  });

  it('silently ignores post-playback background warm-up failures without showing an inline alert', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const failedWarm = createDeferred();
    const warm = vi.fn(() => failedWarm.promise);
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      suspend: vi.fn(),
      release: vi.fn(),
      start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
    };

    await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));

    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();

    await act(async () => {
      failedWarm.reject(new Error('Permission denied'));
      await Promise.resolve();
    });

    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not warm in background when Play example fails, is interrupted, or ends on a locked question', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const warm = vi.fn(() => Promise.resolve());
    const suspend = vi.fn();
    let playbackAttempt = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      suspend,
      release: vi.fn(),
      start: () =>
        Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.6) }),
          cancel() {},
        }),
    };

    await openQuestion(
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind?: string } | undefined;
        if (body?.kind === 'card-word') {
          return json(200, {
            data: { url: 'https://audio.test/word.mp3', expiresAt: '', durationMs: 1 },
          });
        }
        playbackAttempt += 1;
        if (playbackAttempt === 1) {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        return json(200, {
          data: {
            url: `https://audio.test/ex-${playbackAttempt}.mp3`,
            expiresAt: '',
            durationMs: 1,
          },
        });
      },
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );

    // 1. Fetch failure -> shows Retry, does not warm.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    expect(await screen.findByText("Audio isn't available right now.")).toBeVisible();
    expect(warm).not.toHaveBeenCalled();

    // 2. Retry suspends mic before playing; media error -> does not warm.
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-2.mp3'));
    expect(suspend).toHaveBeenCalledTimes(2);
    act(() => {
      speech.dispatchEvent(new Event('error'));
    });
    expect(warm).not.toHaveBeenCalled();

    // 3. Interrupted by pressing Hold to speak -> does not warm even if ended fires later.
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-3.mp3'));
    await holdAndRelease();
    await screen.findByText('Recorded · 1.6s');
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();

    // 4. Question locked (answered) -> Play example ends without re-warming.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-4.mp3'));
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();
  });

  it('suspends mic before Play recording, warms after ended or manual stop, and skips warm when interrupted', async () => {
    const fakeSession = installFakeAudioSession('auto');
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const playedElements: HTMLMediaElement[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playedElements.push(this);
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      const warm = vi.fn(() => Promise.resolve());
      const suspend = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend,
        release: vi.fn(),
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.8) }),
            cancel() {},
          }),
      };

      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));
      await holdAndRelease();
      await screen.findByText('Recorded · 1.8s');

      // 1. Play recording suspends mic and sets playback; natural ended warms in background.
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(warm).not.toHaveBeenCalled();

      act(() => {
        playedElements[playedElements.length - 1].dispatchEvent(new Event('ended'));
      });
      expect(await screen.findByRole('button', { name: 'Play your recording' })).toBeVisible();
      expect(warm).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeEnabled();

      // 2. Manual click on Stop recording warms in background.
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(2);
      expect(fakeSession.session.type).toBe('playback');

      await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));
      expect(await screen.findByRole('button', { name: 'Play your recording' })).toBeVisible();
      expect(warm).toHaveBeenCalledTimes(2);

      // 3. Interrupted by Play example -> stops recording without warming, then Play example suspends.
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));
      expect(screen.getByRole('button', { name: 'Play your recording' })).toBeVisible();
      expect(warm).toHaveBeenCalledTimes(2);

      // 4. Interrupted by Hold to speak -> does not trigger warm.
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      const button = holdButton();
      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      await screen.findByText('Recording… 0:00');
      fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
      await screen.findByText('Recorded · 1.8s');
      expect(warm).toHaveBeenCalledTimes(2);
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      fakeSession.restore();
    }
  });

  it('keeps the warmed mic on invalid verdict and suspends with playback audioSession on answered, changed and offline verdicts', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      const suspend = vi.fn();
      const release = vi.fn();
      const responses = [
        () => speakInvalidAnswer(),
        () => resultAnswer({ round: 3 }),
        () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
        () => json(409, errorBody('CONFLICT')),
        () => noResponse(),
      ];
      let index = 0;
      recorderGlobal.__vextoSpeakRecorder = {
        warm: vi.fn(() => Promise.resolve()),
        suspend,
        release,
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.5) }),
            cancel() {},
          }),
      };

      await openSpeak(
        nextRoute(
          () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '第一题' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '第二题' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '第三题' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '第四题' })),
        ),
        speakSubmitRoute(() => responses[index++]()),
      );
      await screen.findByText('第一题');

      // 1. Invalid verdict keeps the mic warm without calling suspend or release; Submit unlocked
      // speech audio in 'playback' routing synchronously.
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();
      expect(suspend).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // 2. Correct verdict suspends mic and restores playback.
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // 3. Incorrect verdict on next question suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第二题');
      const suspendsBeforeSecond = suspend.mock.calls.length;
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(suspendsBeforeSecond + 1);
      expect(fakeSession.session.type).toBe('playback');

      // 4. 409 CONFLICT (changed) verdict suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第三题');
      const suspendsBeforeThird = suspend.mock.calls.length;
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('This word changed on another device.')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(suspendsBeforeThird + 1);
      expect(fakeSession.session.type).toBe('playback');

      // 5. Offline verdict suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第四题');
      const suspendsBeforeFourth = suspend.mock.calls.length;
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(suspendsBeforeFourth + 1);
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');
    } finally {
      fakeSession.restore();
    }
  });

  it('releases on leave, visibility hidden and pagehide, restores playback without auto-warming on visible or Next', async () => {
    const fakeSession = installFakeAudioSession('play-and-record');
    try {
      const warm = vi.fn(() => Promise.resolve());
      const suspend = vi.fn();
      const release = vi.fn();
      const cancelSpy = vi.fn();
      let clipSeq = 0;
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend,
        release,
        start: () => {
          clipSeq += 1;
          const duration = clipSeq === 1 ? 1.5 : 2.1;
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(duration) }),
            cancel: cancelSpy,
          });
        },
      };

      const sent = standIn(
        fetchMock,
        nextRoute(
          () => questionAnswer(speakQuestion({ cardId: 'card-1' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '第二题释义' })),
        ),
        speakSubmitRoute(() => resultAnswer({ round: 3 })),
      );
      renderWithCache(leaveableReviewPage('speak'));
      await screen.findByText(MEANING);
      expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
      expect(warm).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // Record once, then start a second hold and hide the tab: cancels silently, releases and sets playback.
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');

      const button = holdButton();
      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      await screen.findByText('Recording… 0:00');
      fakeSession.session.type = 'auto';
      act(() => setDocumentVisibility('hidden'));

      expect(release).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('Recorded · 1.5s')).toBeVisible();

      // Foreground return stays in playback without auto-warming; Hold to re-record is immediately enabled.
      fakeSession.session.type = 'auto';
      act(() => setDocumentVisibility('visible'));
      expect(warm).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');
      expect(screen.getByRole('button', { name: 'Hold to re-record' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Play your recording' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();

      // pagehide while recording also releases, restores playback, and silently cancels.
      fireEvent.pointerDown(holdButton(), { button: 0, pointerId: 2 });
      await screen.findByText('Recording… 0:00');
      fakeSession.session.type = 'auto';
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(release).toHaveBeenCalledTimes(2);
      expect(cancelSpy).toHaveBeenCalledTimes(2);
      expect(fakeSession.session.type).toBe('playback');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('Recorded · 1.5s')).toBeVisible();

      // Submit and advance Next -> suspends on answer/transition without auto-warming or ending session.
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByText('第二题释义')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);
      expect(warm).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(2);
      expect(suspend).toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // Leaving Speak releases the microphone immediately and restores playback.
      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
      await screen.findByText('Other page');
      expect(release).toHaveBeenCalledTimes(3);
      expect(fakeSession.session.type).toBe('playback');
    } finally {
      fakeSession.restore();
    }
  });

  it('does not touch the Speak microphone in Spell or Translate modes', async () => {
    const warm = vi.fn(() => Promise.resolve());
    const release = vi.fn();
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      release,
      start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
    };

    standIn(
      fetchMock,
      nextRoute(() => noQuestionAnswer(null)),
    );
    renderWithCache(reviewPage('spell'));
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    act(() => setDocumentVisibility('hidden'));
    act(() => setDocumentVisibility('visible'));
    cleanup();

    expect(warm).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('shows immediate Starting… feedback on active hold when start() is deferred, blocks controls and Enter, then transitions to Recording…', async () => {
    const deferredStart = createDeferred<ActiveRecording>();
    let call = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.2) }),
            cancel() {},
          });
        }
        return deferredStart.promise;
      },
    };
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');

    const holder = { pause: vi.fn() };
    takeAudioFocus(holder);

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });

    expect(holder.pause).toHaveBeenCalledOnce();
    expect(button).toHaveTextContent('Starting…');
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button.querySelector('[data-icon="loader-circle"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    expect(screen.queryByText('Recorded · 1.2s')).toBeNull();

    // Global Enter while starting must not submit the prior clip.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(speakSubmits(sent)).toHaveLength(0);

    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve({ ok: true, clip: makeClip(2.4) }),
        cancel() {},
      });
      await deferredStart.promise;
    });

    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(button.querySelector('.record-dot')).not.toBeNull();
    expect(button).not.toHaveAttribute('aria-busy');

    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Recorded · 2.4s')).toBeVisible();
  });

  it('clears Starting… immediately and reports too-short error on early inside release (pointer and Space)', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const pendingPointer = createDeferred<ActiveRecording>();
    const pendingKey = createDeferred<ActiveRecording>();
    let call = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.2) }),
            cancel() {},
          });
        }
        return call === 2 ? pendingPointer.promise : pendingKey.promise;
      },
    };
    await openQuestion();
    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');

    // Early pointer release inside while still Starting…
    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
    expect(button).toHaveTextContent('Starting…');

    fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...center });
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.getByText('Recorded · 1.2s')).toBeVisible();

    const unexpectedClip = makeClip(1.9);
    await act(async () => {
      pendingPointer.resolve({
        stop: () => Promise.resolve({ ok: true, clip: unexpectedClip }),
        cancel() {},
      });
      await pendingPointer.promise;
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);
    expect(revokeSpy).toHaveBeenCalledWith(unexpectedClip.objectUrl);
    expect(screen.getByText('Recorded · 1.2s')).toBeVisible();

    // Early keyboard Space release while still Starting…
    fireEvent.keyDown(button, { key: ' ' });
    expect(button).toHaveTextContent('Starting…');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.keyUp(button, { key: ' ' });
    expect(button).toHaveTextContent('Hold to re-record');

    await act(async () => {
      pendingKey.resolve({
        stop: () => Promise.resolve({ ok: false, message: TOO_SHORT_ERROR }),
        cancel() {},
      });
      await pendingKey.promise;
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);
    expect(screen.getByText('Recorded · 1.2s')).toBeVisible();
  });

  it('handles pointer drag-out 12px tolerance, move-back recovery, silent cancel, pointercancel, auto-stop while cancelling, and secondary pointer isolation', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const release = vi.fn();
    const cancelSpy = vi.fn();
    const stopSpy = vi.fn(() => Promise.resolve({ ok: true as const, clip: makeClip(2.3) }));
    let lastAutoStop: ((outcome: RecordingOutcome) => void) | null = null;
    let deferredStart: ReturnType<typeof createDeferred<ActiveRecording>> | null = null;
    let call = 0;

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release,
      start(onAutoStop) {
        lastAutoStop = onAutoStop;
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.2) }),
            cancel() {},
          });
        }
        if (deferredStart) {
          const pending = deferredStart;
          deferredStart = null;
          return pending.promise;
        }
        return Promise.resolve({ stop: stopSpy, cancel: cancelSpy });
      },
    };

    await openQuestion();
    await screen.findByRole('button', { name: 'Hold to speak' });
    await holdAndRelease();
    await screen.findByText('Recorded · 1.2s');

    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const withinBoundary = { clientX: rect.left - 12, clientY: rect.top - 12 };
    const outsideBoundary = { clientX: center.clientX, clientY: rect.top - 13 };

    // 1. Recording: 12px inside stays Recording…; >12px switches to Release to cancel;
    // secondary pointerId is ignored; moving back inside recovers and saves.
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
    await screen.findByText('Recording… 0:00');

    fireEvent.pointerMove(button, { pointerId: 1, ...withinBoundary });
    expect(button).toHaveTextContent('Recording… 0:00');

    // Secondary pointer events must not affect active hold.
    fireEvent.pointerDown(button, { button: 0, pointerId: 2, ...center });
    fireEvent.pointerMove(button, { pointerId: 2, ...outsideBoundary });
    fireEvent.pointerUp(button, { button: 0, pointerId: 2, ...outsideBoundary });
    fireEvent.pointerCancel(button, { pointerId: 2 });
    expect(button).toHaveTextContent('Recording… 0:00');

    fireEvent.pointerMove(button, { pointerId: 1, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');
    expect(button.className).toContain('border-dashed!');
    expect(button.querySelector('[data-icon="x"]')).not.toBeNull();
    expect(button.textContent).not.toContain('0:00');
    expect(button).not.toHaveAttribute('aria-busy');

    fireEvent.pointerMove(button, { pointerId: 1, ...withinBoundary });
    expect(button).toHaveTextContent('Recording… 0:00');
    expect(button.querySelector('.record-dot')).not.toBeNull();

    fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...center });
    expect(await screen.findByText('Recorded · 2.3s')).toBeVisible();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // 2. Release outside during Recording… silently cancels and preserves prior clip & warm mic.
    fireEvent.pointerDown(button, { button: 0, pointerId: 3, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerMove(button, { pointerId: 3, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');
    fireEvent.pointerUp(button, { button: 0, pointerId: 3, ...outsideBoundary });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 2.3s')).toBeVisible();
    expect(release).not.toHaveBeenCalled();

    // 3. pointercancel during Recording… silently cancels.
    fireEvent.pointerDown(button, { button: 0, pointerId: 4, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerCancel(button, { pointerId: 4 });
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 2.3s')).toBeVisible();

    // 4. 10s auto-stop while pointer is outside discards the clip silently.
    fireEvent.pointerDown(button, { button: 0, pointerId: 5, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerMove(button, { pointerId: 5, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');

    const discardedAutoClip = makeClip(10);
    act(() => {
      lastAutoStop?.({ ok: true, clip: discardedAutoClip });
    });
    expect(revokeSpy).toHaveBeenCalledWith(discardedAutoClip.objectUrl);
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 2.3s')).toBeVisible();

    // 5. Drag outside during Starting… -> Release to cancel -> move back -> drag outside & release.
    const startingDeferred = createDeferred<ActiveRecording>();
    deferredStart = startingDeferred;
    fireEvent.pointerDown(button, { button: 0, pointerId: 6, ...center });
    expect(button).toHaveTextContent('Starting…');
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.pointerMove(button, { pointerId: 6, ...withinBoundary });
    expect(button).toHaveTextContent('Starting…');

    fireEvent.pointerMove(button, { pointerId: 6, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');
    expect(button).not.toHaveAttribute('aria-busy');

    fireEvent.pointerMove(button, { pointerId: 6, ...withinBoundary });
    expect(button).toHaveTextContent('Starting…');
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.pointerMove(button, { pointerId: 6, ...outsideBoundary });
    fireEvent.pointerUp(button, { button: 0, pointerId: 6, ...outsideBoundary });
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 2.3s')).toBeVisible();

    const lateCancel = vi.fn();
    await act(async () => {
      startingDeferred.resolve({ stop: stopSpy, cancel: lateCancel });
      await startingDeferred.promise;
    });
    expect(lateCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();

    // 6. pointercancel during Starting… silently cancels.
    const cancelDuringStart = createDeferred<ActiveRecording>();
    deferredStart = cancelDuringStart;
    fireEvent.pointerDown(button, { button: 0, pointerId: 7, ...center });
    expect(button).toHaveTextContent('Starting…');
    fireEvent.pointerCancel(button, { pointerId: 7 });
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 2.3s')).toBeVisible();

    const lateCancel2 = vi.fn();
    await act(async () => {
      cancelDuringStart.resolve({ stop: stopSpy, cancel: lateCancel2 });
      await cancelDuringStart.promise;
    });
    expect(lateCancel2).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('ignores pointer drag-out during keyboard Space and Enter hold', async () => {
    const warm = vi.fn(() => Promise.resolve());
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      release: vi.fn(),
      start: () =>
        Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.7) }),
          cancel() {},
        }),
    };
    await openQuestion();
    await screen.findByRole('button', { name: 'Hold to speak' });
    expect(warm).not.toHaveBeenCalled();

    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const outside = { clientX: rect.left + rect.width / 2, clientY: rect.top - 50 };

    fireEvent.keyDown(button, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.pointerMove(button, { pointerId: 1, ...outside });
    fireEvent.pointerCancel(button, { pointerId: 1 });
    expect(button).toHaveTextContent('Recording… 0:00');
    fireEvent.keyUp(button, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.7s')).toBeVisible();

    fireEvent.keyDown(button, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.pointerMove(button, { pointerId: 1, ...outside });
    expect(button).toHaveTextContent('Recording… 0:00');
    fireEvent.keyUp(button, { key: 'Enter' });
    expect(await screen.findByText('Recorded · 1.7s')).toBeVisible();
  });

  it('suppresses late errors when the page hides while active.stop() is settling and reports too-short when early-release stop rejects', async () => {
    const pendingStop = createDeferred<RecordingOutcome>();
    const pendingEarlyStart = createDeferred<ActiveRecording>();
    const pendingEarlyHiddenStart = createDeferred<ActiveRecording>();
    const pendingEarlyHiddenStop = createDeferred<RecordingOutcome>();
    let call = 0;

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release: vi.fn(),
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => pendingStop.promise,
            cancel() {},
          });
        }
        return call === 2 ? pendingEarlyStart.promise : pendingEarlyHiddenStart.promise;
      },
    };

    await openQuestion();
    await screen.findByRole('button', { name: 'Hold to speak' });

    // 1. Normal release followed by hiding the page while active.stop() is still pending.
    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

    act(() => setDocumentVisibility('hidden'));
    await act(async () => {
      pendingStop.resolve({ ok: false, message: TOO_SHORT_ERROR });
      await pendingStop.promise;
    });
    expect(screen.queryByRole('alert')).toBeNull();

    // Return to foreground and verify early-release active.stop() rejection reports TOO_SHORT_ERROR.
    act(() => setDocumentVisibility('visible'));
    await screen.findByRole('button', { name: 'Hold to speak' });

    fireEvent.pointerDown(button, { button: 0, pointerId: 2 });
    expect(button).toHaveTextContent('Starting…');
    fireEvent.pointerUp(button, { button: 0, pointerId: 2 });
    expect(button).toHaveTextContent('Hold to speak');

    await act(async () => {
      pendingEarlyStart.resolve({
        stop: () => Promise.reject(new Error('stop failed')),
        cancel() {},
      });
      await pendingEarlyStart.promise;
      await Promise.resolve();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);

    // 2. Early release in Starting…, then hiding while active.stop() settles suppresses late error.
    fireEvent.pointerDown(button, { button: 0, pointerId: 3 });
    expect(button).toHaveTextContent('Starting…');
    fireEvent.pointerUp(button, { button: 0, pointerId: 3 });

    await act(async () => {
      pendingEarlyHiddenStart.resolve({
        stop: () => pendingEarlyHiddenStop.promise,
        cancel() {},
      });
      await pendingEarlyHiddenStart.promise;
    });
    act(() => setDocumentVisibility('hidden'));

    await act(async () => {
      pendingEarlyHiddenStop.resolve({ ok: false, message: TOO_SHORT_ERROR });
      await pendingEarlyHiddenStop.promise;
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancels silently on pointerup at (0, 0) after pointerdown at button center without intermediate pointermove', async () => {
    const cancelSpy = vi.fn();
    const stopSpy = vi.fn(() => Promise.resolve({ ok: true as const, clip: makeClip(2.0) }));
    let call = 0;

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release: vi.fn(),
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.4) }),
            cancel() {},
          });
        }
        return Promise.resolve({ stop: stopSpy, cancel: cancelSpy });
      },
    };

    await openQuestion();
    await screen.findByRole('button', { name: 'Hold to speak' });
    await holdAndRelease();
    await screen.findByText('Recorded · 1.4s');

    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };

    fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(button).toHaveTextContent('Hold to re-record');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Recorded · 1.4s')).toBeVisible();
  });

  it('releases the Speak microphone immediately on sign-out and unregisters on leave', async () => {
    const fakeSession = installFakeAudioSession('play-and-record');
    try {
      const warm = vi.fn(() => Promise.resolve());
      const release = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        release,
        start: () => Promise.reject(new Error(MIC_ACCESS_ERROR)),
      };

      standIn(
        fetchMock,
        nextRoute(() => questionAnswer(speakQuestion())),
      );
      renderWithCache(leaveableReviewPage('speak'));
      await screen.findByText(MEANING);
      expect(warm).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(0);
      expect(fakeSession.session.type).toBe('playback');

      fakeSession.session.type = 'auto';
      act(() => runSignOutCleanups());
      expect(release).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');

      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
      await screen.findByText('Other page');
      expect(release).toHaveBeenCalledTimes(2);
      expect(fakeSession.session.type).toBe('playback');

      act(() => runSignOutCleanups());
      expect(release).toHaveBeenCalledTimes(2);
    } finally {
      fakeSession.restore();
    }
  });

  it('stops Play recording and revokes the clip on sign-out and never re-warms even if ended fires afterward', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const playedElements: HTMLMediaElement[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playedElements.push(this);
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      const clip = makeClip(1.8);
      const warm = vi.fn(() => Promise.resolve());
      const release = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend: vi.fn(),
        release,
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip }),
            cancel() {},
          }),
      };

      await openQuestion();
      await holdAndRelease();
      await screen.findByText('Recorded · 1.8s');

      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();

      act(() => runSignOutCleanups());

      expect(release).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith(clip.objectUrl);
      expect(screen.queryByRole('button', { name: 'Stop recording' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Play your recording' })).toBeNull();
      expect(pauseSpy).toHaveBeenCalled();

      act(() => {
        playedElements[playedElements.length - 1].dispatchEvent(new Event('ended'));
      });
      expect(warm).not.toHaveBeenCalled();
    } finally {
      revokeSpy.mockRestore();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it('stops Play example and Play recording on pagehide, releases mic, and never re-warms on late ended', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const speechPauseSpy = vi.spyOn(speech, 'pause');
    const playedElements: HTMLMediaElement[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playedElements.push(this);
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      const warm = vi.fn(() => Promise.resolve());
      const release = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend: vi.fn(),
        release,
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.8) }),
            cancel() {},
          }),
      };

      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));
      await holdAndRelease();
      await screen.findByText('Recorded · 1.8s');

      // 1. pagehide while Play example is playing stops speech, releases mic, and ignores late ended.
      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));
      const speechPausesBefore = speechPauseSpy.mock.calls.length;

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(release).toHaveBeenCalledTimes(1);
      expect(speechPauseSpy.mock.calls.length).toBeGreaterThan(speechPausesBefore);

      act(() => {
        speech.dispatchEvent(new Event('ended'));
      });
      expect(warm).not.toHaveBeenCalled();

      // Re-activate via visible so Play recording can be exercised cleanly.
      act(() => setDocumentVisibility('visible'));

      // 2. pagehide while Play recording is playing stops clip, releases mic, and ignores late ended.
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(release).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: 'Play your recording' })).toBeVisible();

      act(() => {
        playedElements[playedElements.length - 1].dispatchEvent(new Event('ended'));
      });
      expect(warm).not.toHaveBeenCalled();
    } finally {
      speechPauseSpy.mockRestore();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it('cancels an early-released pending getUserMedia before Play example or Play recording without showing MIC_ACCESS_ERROR or leaking tracks', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const hadMediaRecorder = typeof globalThis.MediaRecorder !== 'undefined';
    try {
      installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));
      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');

      // Switch to real browser capture path with deferred getUserMedia resolutions.
      delete recorderGlobal.__vextoSpeakRecorder;
      if (!hadMediaRecorder) {
        Object.defineProperty(globalThis, 'MediaRecorder', {
          value: class FakeMediaRecorder {},
          configurable: true,
          writable: true,
        });
      }
      const pendingStreams = [createDeferred<MediaStream>(), createDeferred<MediaStream>()];
      let captureCall = 0;
      const getUserMedia = vi.fn(() => pendingStreams[captureCall++].promise);
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia },
        configurable: true,
      });

      const makeFakeStream = () => {
        const track = {
          readyState: 'live' as MediaStreamTrackState,
          stop: vi.fn(() => {
            track.readyState = 'ended';
          }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
        return {
          track,
          stream: { getTracks: () => [track] } as unknown as MediaStream,
        };
      };

      // 1. Early release inside Starting…, then Play example before getUserMedia resolves.
      const button = holdButton();
      const rect = button.getBoundingClientRect();
      const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
      expect(button).toHaveTextContent('Starting…');
      fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...center });
      expect(button).toHaveTextContent('Hold to re-record');
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));

      const lateStream1 = makeFakeStream();
      await act(async () => {
        pendingStreams[0].resolve(lateStream1.stream);
        await pendingStreams[0].promise;
        await Promise.resolve();
      });
      expect(lateStream1.track.stop).toHaveBeenCalledOnce();
      expect(screen.queryByRole('alert')).toBeNull();

      // 2. Early release inside Starting…, then Play recording before getUserMedia resolves.
      fireEvent.pointerDown(button, { button: 0, pointerId: 2, ...center });
      expect(button).toHaveTextContent('Starting…');
      fireEvent.pointerUp(button, { button: 0, pointerId: 2, ...center });
      expect(button).toHaveTextContent('Hold to re-record');
      expect(getUserMedia).toHaveBeenCalledTimes(2);

      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();

      const lateStream2 = makeFakeStream();
      await act(async () => {
        pendingStreams[1].resolve(lateStream2.stream);
        await pendingStreams[1].promise;
        await Promise.resolve();
      });
      expect(lateStream2.track.stop).toHaveBeenCalledOnce();
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      if (originalMediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
      } else {
        Reflect.deleteProperty(navigator, 'mediaDevices');
      }
      if (!hadMediaRecorder) {
        Reflect.deleteProperty(globalThis, 'MediaRecorder');
      }
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it('disables SpeechFailureRow Retry while Starting… and Recording… so it cannot interrupt capture', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const deferredStart = createDeferred<ActiveRecording>();
    const suspend = vi.fn();
    let playbackAttempt = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      suspend,
      release: vi.fn(),
      start: () => deferredStart.promise,
    };

    const sent = await openQuestion((request) => {
      if (request.path !== '/api/media/playback') {
        return undefined;
      }
      playbackAttempt += 1;
      if (playbackAttempt === 1) {
        return json(503, errorBody('UNAVAILABLE', true));
      }
      return json(200, {
        data: { url: 'https://audio.test/ex-retry.mp3', expiresAt: '', durationMs: 1 },
      });
    });

    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    expect(await screen.findByText("Audio isn't available right now.")).toBeVisible();
    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toBeEnabled();
    expect(suspend).toHaveBeenCalledTimes(1);

    // While Starting…, Retry is disabled and clicking it does not trigger playback or suspend.
    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    expect(button).toHaveTextContent('Starting…');
    expect(retryButton).toBeDisabled();
    fireEvent.click(retryButton);
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(sent.filter((request) => request.path === '/api/media/playback')).toHaveLength(1);

    // While Recording…, Retry stays disabled and cannot interrupt the active recording.
    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve({ ok: true, clip: makeClip(1.6) }),
        cancel() {},
      });
      await deferredStart.promise;
    });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(retryButton).toBeDisabled();
    fireEvent.click(retryButton);
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(sent.filter((request) => request.path === '/api/media/playback')).toHaveLength(1);

    // After releasing the hold, Retry is re-enabled and works normally.
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Recorded · 1.6s')).toBeVisible();
    expect(retryButton).toBeEnabled();

    await userEvent.click(retryButton);
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-retry.mp3'));
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it('supports global Space hold-to-record, e/p/ArrowLeft/ArrowRight, and Enter submit then Next', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    let startCalls = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.8) }),
          cancel() {},
        });
      },
    };
    try {
      const sent = await openSpeak(
        nextRoute(
          () => questionAnswer(speakQuestion()),
          () => noQuestionAnswer(null),
        ),
        playbackRoute('https://audio.test/speak-ex.mp3'),
        speakSubmitRoute(() => resultAnswer({ round: 3 })),
      );
      await screen.findByText(MEANING);
      (document.activeElement as HTMLElement | null)?.blur();

      await userEvent.keyboard('e');
      await waitFor(() => expect(speech.src).toBe('https://audio.test/speak-ex.mp3'));
      expect(sent.find((request) => request.path === '/api/media/playback')?.body).toEqual({
        kind: 'card-example',
        cardId: 'card-1',
        exampleId: 'example-1',
      });

      await userEvent.keyboard('{ArrowRight}');
      expect(screen.getByText('2 / 2')).toBeVisible();
      expect(await screen.findByText('Example 2 of 2')).toBeVisible();

      await userEvent.keyboard('{ArrowLeft}');
      expect(screen.getByText('1 / 2')).toBeVisible();
      expect(await screen.findByText('Example 1 of 2')).toBeVisible();

      // Global Space starts recording without focusing the hold button.
      expect(holdButton()).not.toHaveFocus();
      const spaceDown = new KeyboardEvent('keydown', {
        key: ' ',
        repeat: false,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(spaceDown);
      expect(spaceDown.defaultPrevented).toBe(true);
      expect(await screen.findByText('Recording… 0:00')).toBeVisible();

      const spaceRepeat = new KeyboardEvent('keydown', {
        key: ' ',
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(spaceRepeat);
      expect(spaceRepeat.defaultPrevented).toBe(true);
      expect(startCalls).toBe(1);

      // Example navigation and playback are disabled while recording.
      await userEvent.keyboard('{ArrowRight}');
      expect(screen.getByText('1 / 2')).toBeVisible();

      fireEvent.keyUp(document.body, { key: ' ' });
      expect(await screen.findByText('Recorded · 1.8s')).toBeVisible();

      // p toggles recording playback on and off.
      await userEvent.keyboard('p');
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      await userEvent.keyboard('p');
      expect(await screen.findByRole('button', { name: 'Play your recording' })).toBeVisible();

      // Enter submits once recorded, then advances Next.
      await userEvent.keyboard('{Enter}');
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      expect(speakSubmits(sent)).toHaveLength(1);

      await userEvent.keyboard('{Enter}');
      expect(await screen.findByText('No reviews due.')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it('does not let global Space hijack Play example, and keeps Enter on Hold to re-record as recording', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    const sent = await openQuestion(
      playbackRoute('https://audio.test/play-btn.mp3'),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );

    const playExample = screen.getByRole('button', { name: 'Play the full example' });
    playExample.focus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/play-btn.mp3'));
    expect(screen.queryByText(/Recording…/)).toBeNull();

    // Record once via global Space, then focus Hold to re-record and confirm Enter re-records.
    playExample.blur();
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.keyUp(document.body, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();

    const recordBtn = holdButton();
    recordBtn.focus();
    fireEvent.keyDown(recordBtn, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);
    fireEvent.keyUp(recordBtn, { key: 'Enter' });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);
  });

  it('exits Speak on Shift+Escape only and pauses shortcuts during overlays or modifiers', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    const sent = await openQuestion(playbackRoute('https://audio.test/speak-guard.mp3'));
    (document.activeElement as HTMLElement | null)?.blur();

    const modal = document.createElement('dialog');
    modal.setAttribute('open', '');
    document.body.append(modal);
    try {
      fireEvent.keyDown(document.body, { key: ' ' });
      expect(screen.queryByText(/Recording…/)).toBeNull();
      await userEvent.keyboard('e');
      await userEvent.keyboard('{ArrowRight}');
      await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
      expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(0);
      expect(screen.getByText('1 / 2')).toBeVisible();
      expect(router.replace).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }

    const popover = document.createElement('div');
    popover.setAttribute('role', 'dialog');
    document.body.append(popover);
    try {
      fireEvent.keyDown(document.body, { key: ' ' });
      expect(screen.queryByText(/Recording…/)).toBeNull();
      await userEvent.keyboard('e');
      await userEvent.keyboard('{ArrowRight}');
      await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
      expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(0);
      expect(screen.getByText('1 / 2')).toBeVisible();
      expect(router.replace).not.toHaveBeenCalled();
    } finally {
      popover.remove();
    }

    // Modifier chords do not trigger Speak shortcuts.
    fireEvent.keyDown(document.body, { key: ' ', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'ArrowRight', altKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape', shiftKey: true, ctrlKey: true });
    expect(screen.queryByText(/Recording…/)).toBeNull();
    expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(0);
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(router.replace).not.toHaveBeenCalled();

    // Bare Escape stays in Speak; Shift+Escape returns to Vocabulary.
    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
    expect(peekVocabularyReturn()).toEqual({ focus: '[data-review-mode="speak"]' });
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');
  });

  it('stops an active global Space recording cleanly on window blur and allows subsequent Space holds', async () => {
    let stopCount = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        return Promise.resolve({
          stop: () => {
            stopCount += 1;
            return Promise.resolve({ ok: true, clip: makeClip(stopCount === 1 ? 1.4 : 2.1) });
          },
          cancel() {},
        });
      },
    };
    await openQuestion();
    (document.activeElement as HTMLElement | null)?.blur();

    fireEvent.keyDown(document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(await screen.findByText('Recorded · 1.4s')).toBeVisible();
    expect(stopCount).toBe(1);

    fireEvent.keyDown(document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.keyUp(document.body, { key: ' ' });
    expect(await screen.findByText('Recorded · 2.1s')).toBeVisible();
    expect(stopCount).toBe(2);
  });

  it('synchronously unlocks speech audio and sets playback audioSession on Speak Submit, Enter, offline Retry, and 503 Retry (and not for Spell or Translate)', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      installRecorder(() => ({ ok: true, clip: makeClip(1.6) }));

      // 1. Clicking Submit unlocks synchronously before POST /api/review/speak resolves.
      let speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      const clickSubmit = deferredResponse();
      await openQuestion(
        speakSubmitRoute(() => clickSubmit.promise),
        cardWordUrlRoute(),
      );
      await holdAndRelease();
      await screen.findByText('Recorded · 1.6s');
      fakeSession.session.type = 'auto';

      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');

      await act(async () => {
        clickSubmit.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 1b. Clicking Submit on an unrecorded card also unlocks synchronously before POST resolves.
      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      const emptySubmit = deferredResponse();
      await openQuestion(
        speakSubmitRoute(() => emptySubmit.promise),
        cardWordUrlRoute(),
      );
      fakeSession.session.type = 'auto';

      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');

      await act(async () => {
        emptySubmit.resolve(resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 2. Pressing Enter to submit unlocks synchronously before POST /api/review/speak resolves.
      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      const enterSubmit = deferredResponse();
      await openQuestion(
        speakSubmitRoute(() => enterSubmit.promise),
        cardWordUrlRoute(),
      );
      await holdAndRelease();
      await screen.findByText('Recorded · 1.6s');
      fakeSession.session.type = 'auto';
      (document.activeElement as HTMLElement | null)?.blur();

      fireEvent.keyDown(document.body, { key: 'Enter' });
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');

      await act(async () => {
        enterSubmit.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 3. Offline Retry button and Enter both unlock synchronously before the retried request resolves.
      const offlineRetryBtn = deferredResponse();
      let offlineCall = 0;
      await openQuestion(
        speakSubmitRoute(() => {
          offlineCall += 1;
          return offlineCall === 1 ? noResponse() : offlineRetryBtn.promise;
        }),
        cardWordUrlRoute(),
      );
      await holdAndRelease();
      await screen.findByText('Recorded · 1.6s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');
      await act(async () => {
        offlineRetryBtn.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      const offlineRetryEnter = deferredResponse();
      offlineCall = 0;
      await openQuestion(
        speakSubmitRoute(() => {
          offlineCall += 1;
          return offlineCall === 1 ? noResponse() : offlineRetryEnter.promise;
        }),
        cardWordUrlRoute(),
      );
      await holdAndRelease();
      await screen.findByText('Recorded · 1.6s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      fakeSession.session.type = 'auto';
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Enter' });
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');
      await act(async () => {
        offlineRetryEnter.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 4. 503 toast Retry unlocks synchronously before the retried request resolves.
      const toastRetry = deferredResponse();
      let toastCall = 0;
      await openQuestion(
        speakSubmitRoute(() => {
          toastCall += 1;
          return toastCall === 1 ? json(503, errorBody('UNAVAILABLE', true)) : toastRetry.promise;
        }),
        cardWordUrlRoute(),
      );
      await holdAndRelease();
      await screen.findByText('Recorded · 1.6s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(speech.playCalls).toEqual(['']);
      expect(speech.pauseCount).toBe(1);
      expect(fakeSession.session.type).toBe('playback');
      await act(async () => {
        toastRetry.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 5. Spell and Translate submits do not unlock speech audio or request card-word playback.
      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      fakeSession.session.type = 'auto';
      const spellSent = standIn(
        fetchMock,
        nextRoute(() => questionAnswer(spellQuestion())),
        submitRoute(() => resultAnswer({ round: 3 })),
        cardWordUrlRoute(),
      );
      renderWithCache(reviewPage('spell'));
      await screen.findByText(MEANING);
      await userEvent.fill(screen.getByRole('textbox', { name: 'Your answer' }), 'resilient');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      expect(speech.playCalls).toEqual([]);
      expect(fakeSession.session.type).toBe('auto');
      expect(playbackRequests(spellSent)).toHaveLength(0);
      cleanup();

      speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      fakeSession.session.type = 'auto';
      const translateSent = standIn(
        fetchMock,
        nextRoute(() => questionAnswer(translateQuestion())),
        submitRoute(() => resultAnswer({ answer: MEANING, round: 3 })),
        cardWordUrlRoute(),
      );
      renderWithCache(reviewPage('translate'));
      await screen.findByRole('group', { name: 'Options' });
      await userEvent.click(screen.getByRole('button', { name: new RegExp(MEANING) }));
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      expect(speech.playCalls).toEqual([]);
      expect(fakeSession.session.type).toBe('auto');
      expect(playbackRequests(translateSent)).toHaveLength(0);
    } finally {
      fakeSession.restore();
    }
  });

  it('auto-plays card-word then currently selected card-example and auto-advances after correct, incorrect, empty submit, and round-7 Complete without extra chrome or mic warm-up', async () => {
    const fakeSession = installFakeAudioSession('auto');
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    try {
      const order: string[] = [];
      const warm = vi.fn(() => Promise.resolve());
      const suspend = vi.fn(() => {
        order.push('suspend');
      });
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend,
        release: vi.fn(),
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve({ ok: true, clip: makeClip(1.5) }),
            cancel() {},
          }),
      };

      const cases = [
        {
          question: speakQuestion({ cardId: 'card-1', meaningZh: '题一' }),
          record: true,
          selectSecondExample: false,
          expectedExampleId: 'example-1',
          verdict: () => resultAnswer({ round: 3 }),
          banner: 'Correct · Next review in 4 days',
        },
        {
          question: speakQuestion({ cardId: 'card-2', meaningZh: '题二' }),
          record: true,
          selectSecondExample: true,
          expectedExampleId: 'example-2',
          verdict: () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
          banner: 'resilient · Try again in 10 mins',
        },
        {
          question: speakQuestion({ cardId: 'card-3', meaningZh: '题三' }),
          record: false,
          selectSecondExample: false,
          expectedExampleId: 'example-1',
          verdict: () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
          banner: 'resilient · Try again in 10 mins',
        },
        {
          question: speakQuestion({ cardId: 'card-4', meaningZh: '题四', nextRound: 7 }),
          record: true,
          selectSecondExample: false,
          expectedExampleId: 'example-1',
          verdict: () => resultAnswer({ round: 7 }),
          banner: 'Correct · Complete',
        },
      ];
      let verdictIndex = 0;

      const sent = await openSpeak(
        nextRoute(
          ...cases.map(
            ({ question }) =>
              () =>
                questionAnswer(question),
          ),
          () => noQuestionAnswer(null),
        ),
        speakSubmitRoute(() => cases[verdictIndex++].verdict()),
        (request) => {
          if (request.path !== '/api/media/playback') {
            return undefined;
          }
          const body = request.body as { kind: string; cardId: string; exampleId?: string };
          if (body.kind === 'card-word') {
            order.push(`word:${body.cardId}`);
            return json(200, {
              data: {
                url: `https://audio.test/word-${body.cardId}.mp3`,
                expiresAt: futureExpiry(),
                durationMs: 1,
              },
            });
          }
          order.push(`example:${body.cardId}:${body.exampleId ?? ''}`);
          return json(200, {
            data: {
              url: `https://audio.test/ex-${body.cardId}-${body.exampleId ?? '1'}.mp3`,
              expiresAt: futureExpiry(),
              durationMs: 1,
            },
          });
        },
      );

      const expectedRecordedButtons = [
        'Close review and return to Vocabulary',
        'Play the full example',
        'Previous example',
        'Next example',
        'Hold to re-record',
        'Play your recording',
        'Next',
      ];
      const expectedEmptyButtons = [
        'Close review and return to Vocabulary',
        'Play the full example',
        'Previous example',
        'Next example',
        'Hold to speak',
        'Next',
      ];

      for (const [index, item] of cases.entries()) {
        await screen.findByText(item.question.meaningZh);
        order.length = 0;
        if (item.selectSecondExample) {
          await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
          expect(screen.getByText('2 / 2')).toBeVisible();
        }
        if (item.record) {
          await holdAndRelease();
          await screen.findByText('Recorded · 1.5s');
        }
        fakeSession.session.type = 'auto';
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

        const expectedWordUrl = `https://audio.test/word-${item.question.cardId}.mp3`;
        const expectedExampleUrl = `https://audio.test/ex-${item.question.cardId}-${item.expectedExampleId}.mp3`;
        expect(await screen.findByText(item.banner)).toBeVisible();
        await waitFor(() => expect(speech.src).toBe(expectedWordUrl));
        expect(fakeSession.session.type).toBe('playback');
        expect(order).toEqual(['suspend', `word:${item.question.cardId}`]);
        expect(
          screen
            .getAllByRole('button')
            .map((el) => el.getAttribute('aria-label') || el.textContent?.trim()),
        ).toEqual(item.record ? expectedRecordedButtons : expectedEmptyButtons);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByText("Audio isn't available right now.")).toBeNull();

        // Word ends -> waits ~300 ms -> plays the example selected at submit time.
        act(() => speech.dispatchEvent(new Event('ended')));
        expect(warm).not.toHaveBeenCalled();
        expect(speech.src).toBe(expectedWordUrl);
        await waitFor(() => expect(speech.src).toBe(expectedExampleUrl), { timeout: 1500 });
        expect(order).toEqual([
          'suspend',
          `word:${item.question.cardId}`,
          `example:${item.question.cardId}:${item.expectedExampleId}`,
        ]);
        expect(
          playbackRequests(sent)
            .slice(index * 2, index * 2 + 2)
            .map((r) => r.body),
        ).toEqual([
          { kind: 'card-word', cardId: item.question.cardId },
          { kind: 'card-example', cardId: item.question.cardId, exampleId: item.expectedExampleId },
        ]);

        // Example ends -> waits ~300 ms -> automatically advances to next card / No reviews due.
        act(() => speech.dispatchEvent(new Event('ended')));
        expect(warm).not.toHaveBeenCalled();
        const nextMeaning = cases[index + 1]?.question.meaningZh ?? 'No reviews due.';
        expect(await screen.findByText(nextMeaning, {}, { timeout: 1500 })).toBeVisible();
        expect(warm).not.toHaveBeenCalled();
      }
      expect(nextRequests(sent)).toHaveLength(cases.length + 1);
    } finally {
      fakeSession.restore();
    }
  });

  it('does not auto-play or auto-advance on invalid, 409, 404, offline, 500, 503, or when leaving during submit', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    const outcomes: Array<() => Response> = [
      () => speakInvalidAnswer(),
      () => json(500, errorBody('INTERNAL', true)),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => noResponse(),
      () => json(409, errorBody('CONFLICT')),
      () => json(404, errorBody('NOT_FOUND')),
    ];
    let step = 0;
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '第一题' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '第二题' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '第三题' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => outcomes[step++]()),
      cardWordUrlRoute(),
    );
    await screen.findByText('第一题');
    await holdAndRelease();
    await screen.findByText('Recorded · 1.5s');

    // invalid
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();

    // 500
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    // 503
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    // NO_RESPONSE (offline)
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 100));
    });
    expect(nextRequests(sent)).toHaveLength(1);

    // 409 CONFLICT on a fresh question
    cleanup();
    const sentConflict = await openQuestion(
      speakSubmitRoute(() => outcomes[step++]()),
      cardWordUrlRoute(),
    );
    await holdAndRelease();
    await screen.findByText('Recorded · 1.5s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 100));
    });
    expect(nextRequests(sentConflict)).toHaveLength(1);

    // 404 NOT_FOUND on a fresh question
    cleanup();
    const sentDeleted = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-4' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => outcomes[step++]()),
      cardWordUrlRoute(),
    );
    await screen.findByText(MEANING);
    await holdAndRelease();
    await screen.findByText('Recorded · 1.5s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('No reviews due.')).toBeVisible();

    // Leaving Speak while submit is in flight
    cleanup();
    const pendingSubmit = deferredResponse();
    const sentLeft = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(speakQuestion({ cardId: 'card-5' }))),
      speakSubmitRoute(() => pendingSubmit.promise),
      cardWordUrlRoute(),
    );
    renderWithCache(leaveableReviewPage('speak'));
    await screen.findByText(MEANING);
    await holdAndRelease();
    await screen.findByText('Recorded · 1.5s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speakSubmits(sentLeft)).toHaveLength(1));
    await leaveAndSettle(pendingSubmit.resolve, resultAnswer({ round: 3 }));

    expect(playbackRequests(sent)).toHaveLength(0);
    expect(playbackRequests(sentConflict)).toHaveLength(0);
    expect(playbackRequests(sentDeleted)).toHaveLength(0);
    expect(playbackRequests(sentLeft)).toHaveLength(0);
    expect(speech.src).toBe('');
  });

  it('degrades silently on word/example failures (skip word -> example, example fail -> 300ms, both fail -> 1.5s) and cancels auto-advance on access errors', async () => {
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    // 1. Word fails (503, 500, 404, offline, audio error, play() rejection) -> skips straight to
    // current example, evicts word cache, shows no error row/toast, and auto-advances ~300 ms
    // after the example ends.
    const wordFailResponses: Record<string, () => Response> = {
      'card-503': () => json(503, errorBody('UNAVAILABLE', true)),
      'card-500': () => json(500, errorBody('INTERNAL', true)),
      'card-404': () => json(404, errorBody('NOT_FOUND')),
      'card-offline': () => noResponse(),
      'card-err': () =>
        json(200, {
          data: {
            url: 'https://audio.test/word-err.mp3',
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        }),
      'card-blocked': () =>
        json(200, {
          data: {
            url: 'https://audio.test/word-blocked.mp3',
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        }),
    };

    const sent = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-503', meaningZh: '词失败503' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-500', meaningZh: '词失败500' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-404', meaningZh: '词失败404' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-offline', meaningZh: '词失败断网' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-err', meaningZh: '词音频错' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-blocked', meaningZh: '词拦截' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-ex-fail', meaningZh: '仅例句失败' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-both-fail', meaningZh: '两段均失败' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind: string; cardId: string; exampleId?: string };
        if (body.cardId === 'card-ex-fail') {
          if (body.kind === 'card-word') {
            return json(200, {
              data: {
                url: 'https://audio.test/word-ex-fail.mp3',
                expiresAt: futureExpiry(),
                durationMs: 1,
              },
            });
          }
          return json(503, errorBody('UNAVAILABLE', true));
        }
        if (body.cardId === 'card-both-fail') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        if (body.kind === 'card-word') {
          return wordFailResponses[body.cardId]();
        }
        return json(200, {
          data: {
            url: `https://audio.test/ex-${body.cardId}-${body.exampleId ?? '1'}.mp3`,
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        });
      },
    );
    const { queryClient: client } = renderWithCache(reviewPage('speak'));

    const networkWordFailures = [
      { meaning: '词失败503', cardId: 'card-503', next: '词失败500' },
      { meaning: '词失败500', cardId: 'card-500', next: '词失败404' },
      { meaning: '词失败404', cardId: 'card-404', next: '词失败断网' },
      { meaning: '词失败断网', cardId: 'card-offline', next: '词音频错' },
    ];
    for (const item of networkWordFailures) {
      await screen.findByText(item.meaning);
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await waitFor(() =>
        expect(speech.src).toBe(`https://audio.test/ex-${item.cardId}-example-1.mp3`),
      );
      expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(
        client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: item.cardId })),
      ).toBeUndefined();
      act(() => speech.dispatchEvent(new Event('ended')));
      expect(await screen.findByText(item.next, {}, { timeout: 1500 })).toBeVisible();
    }

    // Audio element error on word -> evicts word cache, skips straight to example, auto-advances.
    await screen.findByText('词音频错');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-err.mp3'));
    act(() => speech.dispatchEvent(new Event('error')));
    expect(
      client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: 'card-err' })),
    ).toBeUndefined();
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-err-example-1.mp3'));
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('词拦截', {}, { timeout: 1500 })).toBeVisible();

    // Autoplay rejection on word -> evicts word cache, skips to example, auto-advances.
    speech.nextPlayError = new DOMException('NotAllowedError', 'NotAllowedError');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() =>
      expect(speech.src).toBe('https://audio.test/ex-card-blocked-example-1.mp3'),
    );
    expect(
      client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: 'card-blocked' })),
    ).toBeUndefined();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('仅例句失败', {}, { timeout: 1500 })).toBeVisible();

    // 2. Word succeeds & example fails -> evicts example cache, no error row/toast, auto-advances ~300 ms later.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-ex-fail.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('两段均失败', {}, { timeout: 1500 })).toBeVisible();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    expect(
      client.getQueryData(
        speechQueryKey({ kind: 'card-example', cardId: 'card-ex-fail', exampleId: 'example-1' }),
      ),
    ).toBeUndefined();

    // 3. Both word and example fail -> no error row/toast, stays on result row past 300 ms, then
    // auto-advances after ~1.5 s.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 200));
    });
    expect(screen.getByText('两段均失败')).toBeVisible();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      await screen.findByText(
        'No reviews due.',
        {},
        { timeout: SPEAK_AUTO_FALLBACK_DELAY_MS + 1000 },
      ),
    ).toBeVisible();
    expect(
      playbackRequests(sent).filter(
        (r) => (r.body as { cardId: string }).cardId === 'card-both-fail',
      ),
    ).toHaveLength(2);

    // 4. Access errors (401 UNAUTHENTICATED on word, 403 NOT_A_MEMBER on example) cancel auto-advance.
    cleanup();
    const access1 = {
      renewSession: vi.fn(() => Promise.resolve(false)),
      openSignIn: vi.fn(),
      accessChanged: vi.fn(),
    };
    const speechAccess1 = new FakeSpeech();
    setSpeechElementFactory(() => speechAccess1);
    const sent401 = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-401', meaningZh: '未登录' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) =>
        request.path === '/api/media/playback'
          ? json(401, errorBody('UNAUTHENTICATED'))
          : undefined,
    );
    renderWithCache(reviewPage('speak'), access1);
    await screen.findByText('未登录');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await waitFor(() => expect(access1.openSignIn).toHaveBeenCalledOnce());
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_FALLBACK_DELAY_MS + 150));
    });
    expect(screen.getByText('未登录')).toBeVisible();
    expect(nextRequests(sent401)).toHaveLength(1);
    expect(playbackRequests(sent401)).toHaveLength(1);
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();

    cleanup();
    const access2 = {
      renewSession: vi.fn(() => Promise.resolve(false)),
      openSignIn: vi.fn(),
      accessChanged: vi.fn(),
    };
    const speechAccess2 = new FakeSpeech();
    setSpeechElementFactory(() => speechAccess2);
    const sent403 = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-403', meaningZh: '无资格' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind: string };
        return body.kind === 'card-word'
          ? json(200, {
              data: {
                url: 'https://audio.test/word-403.mp3',
                expiresAt: futureExpiry(),
                durationMs: 1,
              },
            })
          : json(403, errorBody('NOT_A_MEMBER'));
      },
    );
    renderWithCache(reviewPage('speak'), access2);
    await screen.findByText('无资格');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speechAccess2.src).toBe('https://audio.test/word-403.mp3'));
    act(() => speechAccess2.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(access2.accessChanged).toHaveBeenCalledOnce(), { timeout: 1500 });
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 150));
    });
    expect(screen.getByText('无资格')).toBeVisible();
    expect(nextRequests(sent403)).toHaveLength(1);
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
  });

  it('interrupts auto-playback, aborts in-flight fetch, cancels timers, and advances immediately on Next click or Enter across every phase', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    const pendingWord2 = deferredResponse();
    const pendingExample5 = deferredResponse();
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '打断1-词播中' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '打断2-词请求中' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '打断3-间隔等待' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '打断4-例句播中' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-5', meaningZh: '打断5-例句请求中' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-6', meaningZh: '打断6-1.5s兜底' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind: string; cardId: string; exampleId?: string };
        if (body.cardId === 'card-2' && body.kind === 'card-word') {
          return pendingWord2.promise;
        }
        if (body.cardId === 'card-5' && body.kind === 'card-example') {
          return pendingExample5.promise;
        }
        if (body.cardId === 'card-6') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        const prefix = body.kind === 'card-word' ? 'word' : `ex-${body.exampleId ?? '1'}`;
        return json(200, {
          data: {
            url: `https://audio.test/${prefix}-${body.cardId}.mp3`,
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        });
      },
    );

    // 1. Clicking Next while card-word is playing stops audio and advances immediately.
    await screen.findByText('打断1-词播中');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    const pauses1 = speech.pauseCount;

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断2-词请求中');
    expect(speech.pauseCount).toBeGreaterThan(pauses1);
    expect(
      playbackRequests(sent).filter(
        (r) => (r.body as { cardId: string; kind: string }).cardId === 'card-1',
      ),
    ).toHaveLength(1);

    // 2. Pressing Enter while card-word fetch is in flight aborts fetch and advances immediately.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await waitFor(() => expect(lastPlaybackSignal()).toBeDefined());
    const signal2 = lastPlaybackSignal();

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    await screen.findByText('打断3-间隔等待');
    expect(signal2?.aborted).toBe(true);
    await act(async () => {
      pendingWord2.resolve(
        json(200, {
          data: {
            url: 'https://audio.test/word-card-2.mp3',
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(speech.src).not.toBe('https://audio.test/word-card-2.mp3');

    // 3. Clicking Next during the 300 ms gap after word cancels timer and advances immediately.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-3.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断4-例句播中');
    await act(async () => {
      await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 100));
    });
    expect(
      playbackRequests(sent).filter(
        (r) =>
          (r.body as { cardId: string; kind: string }).cardId === 'card-3' &&
          (r.body as { kind: string }).kind === 'card-example',
      ),
    ).toHaveLength(0);

    // 4. Pressing Enter while card-example is playing stops audio and advances immediately.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-4.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-4.mp3'), {
      timeout: 1500,
    });
    const pauses4 = speech.pauseCount;

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    await screen.findByText('打断5-例句请求中');
    expect(speech.pauseCount).toBeGreaterThan(pauses4);

    // 5. Clicking Next while card-example fetch is in flight aborts fetch and advances immediately.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-5.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(
      () =>
        expect(
          playbackRequests(sent).some(
            (r) =>
              (r.body as { cardId: string; kind: string }).cardId === 'card-5' &&
              (r.body as { kind: string }).kind === 'card-example',
          ),
        ).toBe(true),
      { timeout: 1500 },
    );
    const signal5 = lastPlaybackSignal();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断6-1.5s兜底');
    expect(signal5?.aborted).toBe(true);
    await act(async () => {
      pendingExample5.resolve(
        json(200, {
          data: {
            url: 'https://audio.test/ex-example-1-card-5.mp3',
            expiresAt: futureExpiry(),
            durationMs: 1,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(speech.src).not.toBe('https://audio.test/ex-example-1-card-5.mp3');

    // 6. Pressing Enter during the 1.5 s fallback advances immediately without waiting 1.5 s.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await waitFor(() =>
      expect(
        playbackRequests(sent).filter((r) => (r.body as { cardId: string }).cardId === 'card-6'),
      ).toHaveLength(2),
    );
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(7);
  });

  it('cancels auto-playback and auto-advance on Play example, e shortcut, or switching examples (button, ArrowRight, swipe), without stopping manual pre-submit Play example', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    try {
      const pendingWord4 = deferredResponse();
      const pendingRec = deferredResponse();
      const sent = standIn(
        fetchMock,
        nextRoute(
          () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '重听按钮取消' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: 'e键取消' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '箭头切例句取消' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '方向键切例句取消' })),
          () => questionAnswer(speakQuestion({ cardId: 'card-5', meaningZh: '横滑取消1.5s' })),
          () =>
            questionAnswer(speakQuestion({ cardId: 'card-6', meaningZh: '答题前切例句与回听' })),
        ),
        speakSubmitRoute(() => resultAnswer({ round: 3 })),
        (request) => {
          if (request.path !== '/api/media/playback') {
            return undefined;
          }
          const body = request.body as { kind: string; cardId: string; exampleId?: string };
          if (body.cardId === 'card-4' && body.kind === 'card-word') {
            return pendingWord4.promise;
          }
          if (body.cardId === 'card-5') {
            return json(503, errorBody('UNAVAILABLE', true));
          }
          if (body.cardId === 'card-rec-inflight') {
            return pendingRec.promise;
          }
          const prefix = body.kind === 'card-word' ? 'word' : `ex-${body.exampleId ?? '1'}`;
          return json(200, {
            data: {
              url: `https://audio.test/${prefix}-${body.cardId}.mp3`,
              expiresAt: futureExpiry(),
              durationMs: 1,
            },
          });
        },
      );
      const { queryClient: client } = renderWithCache(reviewPage('speak'));

      // 1. Clicking Play example while card-word is playing cancels auto-play & auto-advance.
      await screen.findByText('重听按钮取消');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-1.mp3'));
      act(() => speech.dispatchEvent(new Event('ended')));
      await act(async () => {
        await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText('重听按钮取消')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);

      // 2. Pressing `e` during the 300 ms gap after word cancels auto-advance.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('e键取消');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-2.mp3'));
      act(() => speech.dispatchEvent(new Event('ended')));
      (document.activeElement as HTMLElement | null)?.blur();
      await userEvent.keyboard('e');
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-2.mp3'));
      act(() => speech.dispatchEvent(new Event('ended')));
      await act(async () => {
        await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText('e键取消')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);

      // 3. Clicking Next example while auto card-example is playing stops audio & cancels auto-advance.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('箭头切例句取消');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-3.mp3'));
      act(() => speech.dispatchEvent(new Event('ended')));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-3.mp3'), {
        timeout: 1500,
      });
      const pausesBeforeSwitch = speech.pauseCount;
      await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
      expect(speech.pauseCount).toBeGreaterThan(pausesBeforeSwitch);
      expect(screen.getByText('2 / 2')).toBeVisible();
      await act(async () => {
        await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText('箭头切例句取消')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(3);

      // 4. Pressing ArrowRight while card-word fetch is in flight aborts fetch & cancels auto-advance.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('方向键切例句取消');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await waitFor(() =>
        expect(
          playbackRequests(sent).some((r) => (r.body as { cardId: string }).cardId === 'card-4'),
        ).toBe(true),
      );
      const signal4 = lastPlaybackSignal();
      (document.activeElement as HTMLElement | null)?.blur();
      await userEvent.keyboard('{ArrowRight}');
      expect(signal4?.aborted).toBe(true);
      expect(screen.getByText('2 / 2')).toBeVisible();
      await act(async () => {
        pendingWord4.resolve(
          json(200, {
            data: { url: 'https://audio.test/word-card-4.mp3', expiresAt: futureExpiry() },
          }),
        );
        await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText('方向键切例句取消')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(4);

      // 5. Horizontal swipe during 1.5 s fallback cancels the fallback timer.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('横滑取消1.5s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await waitFor(() =>
        expect(
          playbackRequests(sent).filter((r) => (r.body as { cardId: string }).cardId === 'card-5'),
        ).toHaveLength(2),
      );
      const exampleGroup = screen.getByRole('group', { name: 'Example audio' });
      fireEvent.pointerDown(exampleGroup, { clientX: 200, clientY: 100 });
      fireEvent.pointerUp(exampleGroup, { clientX: 100, clientY: 105 });
      expect(screen.getByText('2 / 2')).toBeVisible();
      await act(async () => {
        await new Promise((done) => setTimeout(done, SPEAK_AUTO_FALLBACK_DELAY_MS + 150));
      });
      expect(screen.getByText('横滑取消1.5s')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(5);

      // 6. Pre-submit: switching examples keeps manual Play example playing, and Play recording
      // shares audio focus with silent speech playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('答题前切例句与回听');
      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-6.mp3'));
      const pausesBeforePreSwitch = speech.pauseCount;
      await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
      expect(screen.getByText('2 / 2')).toBeVisible();
      expect(speech.pauseCount).toBe(pausesBeforePreSwitch);

      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      act(() => {
        void playSpeechSilently(client, { kind: 'card-word', cardId: 'card-rec-playing' });
      });
      await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-rec-playing.mp3'));
      const pausesBeforeRecPlay = speech.pauseCount;
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(speech.pauseCount).toBeGreaterThan(pausesBeforeRecPlay);
      expect(await screen.findByRole('button', { name: 'Stop recording' })).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }));

      act(() => {
        void playSpeechSilently(client, { kind: 'card-word', cardId: 'card-rec-inflight' });
      });
      await waitFor(() =>
        expect(
          playbackRequests(sent).some(
            (r) => (r.body as { cardId: string }).cardId === 'card-rec-inflight',
          ),
        ).toBe(true),
      );
      const recSignal = lastPlaybackSignal();
      await userEvent.click(screen.getByRole('button', { name: 'Play your recording' }));
      expect(recSignal?.aborted).toBe(true);
      await act(async () => {
        pendingRec.resolve(
          json(200, {
            data: {
              url: 'https://audio.test/word-card-rec-inflight.mp3',
              expiresAt: futureExpiry(),
            },
          }),
        );
        await Promise.resolve();
      });
      expect(speech.src).not.toBe('https://audio.test/word-card-rec-inflight.mp3');
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it('stops audio, aborts in-flight fetch, and cancels auto-advance timers on Close, Shift+Escape, unmount, pagehide, and sign-out', async () => {
    const runCleanupScenario = async (
      phase: 'playing' | 'inflight' | 'gap' | 'post-example-wait',
      trigger: 'close' | 'shift-escape' | 'unmount' | 'pagehide' | 'signout',
    ) => {
      const speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      const pendingPlayback = deferredResponse();

      const sent = standIn(
        fetchMock,
        nextRoute(
          () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '题一' })),
          () => noQuestionAnswer(null),
        ),
        speakSubmitRoute(() => resultAnswer({ round: 3 })),
        (request) => {
          if (request.path !== '/api/media/playback') {
            return undefined;
          }
          const body = request.body as { kind: string; exampleId?: string };
          if (phase === 'inflight') {
            return pendingPlayback.promise;
          }
          const url =
            body.kind === 'card-word'
              ? 'https://audio.test/word-card-1.mp3'
              : `https://audio.test/ex-card-1-${body.exampleId ?? '1'}.mp3`;
          return json(200, { data: { url, expiresAt: futureExpiry(), durationMs: 1 } });
        },
      );

      const { queryClient: client } = renderWithCache(leaveableReviewPage('speak'));
      await screen.findByText('题一');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();

      if (phase === 'inflight') {
        await waitFor(() => expect(lastPlaybackSignal()).toBeDefined());
      } else {
        await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      }
      if (phase === 'gap') {
        act(() => speech.dispatchEvent(new Event('ended')));
      } else if (phase === 'post-example-wait') {
        act(() => speech.dispatchEvent(new Event('ended')));
        await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'), {
          timeout: 1500,
        });
        act(() => speech.dispatchEvent(new Event('ended')));
      }

      const signal = lastPlaybackSignal();
      const pausesBefore = speech.pauseCount;
      const playbackCountBefore = playbackRequests(sent).length;

      if (trigger === 'close') {
        await userEvent.click(
          screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
        );
      } else if (trigger === 'shift-escape') {
        (document.activeElement as HTMLElement | null)?.blur();
        await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
      } else if (trigger === 'unmount') {
        fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
        await screen.findByText('Other page');
      } else if (trigger === 'pagehide') {
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
        });
      } else {
        act(() => {
          runSignOutCleanups();
        });
      }

      expect(speech.pauseCount).toBeGreaterThan(pausesBefore);
      if (phase === 'inflight') {
        expect(signal?.aborted).toBe(true);
        await act(async () => {
          pendingPlayback.resolve(
            json(200, {
              data: {
                url: 'https://audio.test/word-card-1.mp3',
                expiresAt: futureExpiry(),
                durationMs: 1,
              },
            }),
          );
          await Promise.resolve();
        });
        expect(speech.src).toBe('');
      }
      if (trigger === 'signout') {
        expect(
          client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: 'card-1' })),
        ).toBeUndefined();
      }

      if (phase === 'gap' || phase === 'post-example-wait') {
        await act(async () => {
          await new Promise((done) => setTimeout(done, SPEAK_AUTO_STEP_DELAY_MS + 120));
        });
        expect(playbackRequests(sent)).toHaveLength(playbackCountBefore);
        expect(nextRequests(sent)).toHaveLength(1);
      }

      cleanup();
    };

    for (const trigger of ['close', 'shift-escape', 'unmount', 'pagehide', 'signout'] as const) {
      await runCleanupScenario('playing', trigger);
      await runCleanupScenario('inflight', trigger);
    }
    for (const trigger of ['close', 'unmount', 'pagehide', 'signout'] as const) {
      await runCleanupScenario('gap', trigger);
      await runCleanupScenario('post-example-wait', trigger);
    }
  });

  it('cancels post-judgment card-word auto-play when sign-out runs while POST /api/review/speak is in flight', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    try {
      const clip = makeClip(1.5);
      installRecorder(() => ({ ok: true, clip }));
      const pendingSubmit = deferredResponse();
      const sent = standIn(
        fetchMock,
        nextRoute(() => questionAnswer(speakQuestion({ cardId: 'card-1' }))),
        speakSubmitRoute(() => pendingSubmit.promise),
        cardWordUrlRoute(),
      );
      const { queryClient: client } = renderWithCache(reviewPage('speak'));
      await screen.findByText(MEANING);

      await holdAndRelease();
      await screen.findByText('Recorded · 1.5s');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

      // Sign-out cleanups run before Clerk signOut resolves and before ReviewScreen unmounts.
      act(() => {
        runSignOutCleanups();
      });
      expect(revokeSpy).toHaveBeenCalledWith(clip.objectUrl);

      await act(async () => {
        pendingSubmit.resolve(resultAnswer({ round: 3 }));
        await new Promise((done) => setTimeout(done, 20));
      });

      expect(playbackRequests(sent)).toHaveLength(0);
      expect(speech.src).toBe('');
      expect(speech.playCalls).toEqual(['']);
      expect(
        client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: 'card-1' })),
      ).toBeUndefined();
      expect(client.getQueriesData({ queryKey: ['playback', 'speech'] })).toEqual([]);
      expect(screen.queryByText('Correct · Next review in 4 days')).toBeNull();
    } finally {
      revokeSpy.mockRestore();
    }
  });

  it('cancels post-judgment card-word auto-play when Close is clicked while POST /api/review/speak is in flight', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    const pendingSubmit = deferredResponse();
    const sent = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(speakQuestion({ cardId: 'card-1' }))),
      speakSubmitRoute(() => pendingSubmit.promise),
      cardWordUrlRoute(),
    );
    renderWithCache(reviewPage('speak'));
    await screen.findByText(MEANING);

    await holdAndRelease();
    await screen.findByText('Recorded · 1.5s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

    // Close triggers async navigation while ReviewScreen is still mounted.
    await userEvent.click(
      screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
    );
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');

    await act(async () => {
      pendingSubmit.resolve(resultAnswer({ round: 3 }));
      await new Promise((done) => setTimeout(done, 20));
    });

    expect(playbackRequests(sent)).toHaveLength(0);
    expect(speech.src).toBe('');
    expect(speech.playCalls).toEqual(['']);
    expect(screen.queryByText('Correct · Next review in 4 days')).toBeNull();
  });

  it('blurs Play example on pointer click so Space immediately interrupts loading or playing audio to record, while keyboard activation keeps focus', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const warm = vi.fn(() => Promise.resolve());
    let startCalls = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve({ ok: true, clip: makeClip(1.5) }),
          cancel() {},
        });
      },
    };
    let resolvePendingExample!: (response: Response) => void;
    let playbackCount = 0;
    await openQuestion((request) => {
      if (request.path !== '/api/media/playback') {
        return undefined;
      }
      playbackCount += 1;
      if (playbackCount === 1) {
        return new Promise<Response>((resolve) => {
          resolvePendingExample = resolve;
        });
      }
      return json(200, {
        data: {
          url: `https://audio.test/ex-${playbackCount}.mp3`,
          expiresAt: futureExpiry(),
          durationMs: 1,
        },
      });
    });

    // 1. Pointer click on Play example while fetch is in flight blurs the button so Space records immediately.
    const playExample = screen.getByRole('button', { name: 'Play the full example' });
    await userEvent.click(playExample);
    await waitFor(() => expect(resolvePendingExample).toBeDefined());
    expect(document.activeElement).not.toBe(playExample);
    const firstSignal = lastPlaybackSignal();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(firstSignal?.aborted).toBe(true);
    expect(startCalls).toBe(1);
    expect(warm).not.toHaveBeenCalled();

    // Late resolution of the cancelled fetch does not play or trigger errors.
    await act(async () => {
      resolvePendingExample(
        json(200, {
          data: { url: 'https://audio.test/stale.mp3', expiresAt: futureExpiry(), durationMs: 1 },
        }),
      );
      await Promise.resolve();
    });
    expect(speech.src).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();

    // 2. Pointer click on Play example while playing blurs the button so Space pauses playback and records cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-2.mp3'));
    expect(document.activeElement).not.toBe(playExample);
    const pausesBeforeRecord = speech.pauseCount;

    fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speech.pauseCount).toBeGreaterThan(pausesBeforeRecord);
    expect(startCalls).toBe(2);
    expect(warm).not.toHaveBeenCalled();

    // Stray ended event after interruption does not trigger background warm-up.
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();

    fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();

    // 3. Keyboard activation (detail === 0) retains focus on Play example.
    playExample.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(playExample);
  });

  it('blurs example carousel buttons and Play recording on pointer click so Space immediately starts recording', async () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      installRecorder(() => ({ ok: true, clip: makeClip(1.4) }));
      await openSpeak(
        nextRoute(() =>
          questionAnswer(speakQuestion({ exampleIds: ['example-1', 'example-2', 'example-3'] })),
        ),
      );
      await screen.findByText(MEANING);

      const nextButton = screen.getByRole('button', { name: 'Next example' });
      await userEvent.click(nextButton);
      expect(screen.getByText('2 / 3')).toBeVisible();
      expect(document.activeElement).not.toBe(nextButton);

      const prevButton = screen.getByRole('button', { name: 'Previous example' });
      await userEvent.click(prevButton);
      expect(screen.getByText('1 / 3')).toBeVisible();
      expect(document.activeElement).not.toBe(prevButton);

      fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });
      expect(await screen.findByText('Recording… 0:00')).toBeVisible();
      fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ' });
      expect(await screen.findByText('Recorded · 1.4s')).toBeVisible();

      const playRecording = screen.getByRole('button', { name: 'Play your recording' });
      await userEvent.click(playRecording);
      const stopRecording = await screen.findByRole('button', { name: 'Stop recording' });
      expect(document.activeElement).not.toBe(stopRecording);

      fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });
      expect(await screen.findByText('Recording… 0:00')).toBeVisible();
      fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ' });
      expect(await screen.findByText('Recorded · 1.4s')).toBeVisible();
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });
});
