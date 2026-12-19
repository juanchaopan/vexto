// The Speak review (.docs/design/screens.md, 复习 and Speak, screens 73–80, 91–92, and 94) against
// stand-ins for the review endpoints and a deterministic recorder controller: the meaning, part of
// speech, example audio switcher without leaking text or lemma, session microphone pre-warming and
// lifecycle release, immediate Starting… feedback, hold-to-speak (pointer and keyboard) with
// automatic submission on release (including synchronous speech audio unlock and empty auto-submit
// on silence), pointer drag-out-to-cancel and fresh-stream recovery, 10-second timeout discard,
// local precheck failures, direct empty submissions, correct/incorrect/complete/invalid verdicts,
// post-judgment sequential word -> example auto-play and auto-advance with silent degradation,
// manual interruption, leave/pagehide/sign-out cleanup, offline and 500/503 retries reusing
// operationId, conflict, deleted card, and closing back.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pauseAllAudio, takeAudioFocus } from '../../../lib/ui/audio-focus.ts';
import {
  provideLookup,
  type LookupTarget,
  type SelectionToolRequest,
} from '../../../lib/ui/lookup-bridge.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import {
  setSpeechElementFactory,
  speechQueryKey,
  stopSpeech,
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
  cancelReviewAutoAdvance,
  REVIEW_AUTO_FALLBACK_DELAY_MS,
  REVIEW_AUTO_STEP_DELAY_MS,
} from './review-auto-advance.ts';
import { sessionOf } from './review-session.ts';
import {
  MIC_ACCESS_ERROR,
  releaseSpeakMicrophone,
  TIMEOUT_ERROR,
  TOO_SHORT_ERROR,
  type ActiveRecording,
  type RecordedClip,
  type RecordingOutcome,
  type SpeakRecorderController,
  type SpeakRecorderWindow,
} from './speak-recorder.ts';
import {
  cardWordUrlRoute,
  countRequests,
  deferredResponse,
  FakeSpeech,
  futureExpiry,
  installDualSpeechSlots,
  lastPlaybackSignal as lastPlaybackSignalFrom,
  leaveableReviewPage,
  leaveAndSettle,
  MEANING,
  nextRequests,
  nextRoute,
  noQuestionAnswer,
  noResponse,
  playbackRequests,
  questionAnswer,
  readyCardAudio,
  resultAnswer,
  reviewPage,
  speakInvalidAnswer,
  speakQuestion,
  speakSubmitRoute,
  speakSubmits,
  submitRoute,
  translateQuestion,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/speak',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');
const lastPlaybackSignal = () => lastPlaybackSignalFrom(fetchMock);
const recorderGlobal = globalThis as SpeakRecorderWindow;

function makeClip(durationSeconds = 1.8, mimeType = 'audio/webm;codecs=opus'): RecordedClip {
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: mimeType });
  return {
    blob,
    mimeType,
    durationSeconds,
  };
}

function clipOutcome(durationSeconds = 1.8, mimeType = 'audio/webm;codecs=opus'): RecordingOutcome {
  return { ok: true, kind: 'clip', clip: makeClip(durationSeconds, mimeType) };
}

function silentOutcome(): RecordingOutcome {
  return { ok: true, kind: 'silent' };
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
  cancelReviewAutoAdvance({ stopAudio: true });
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
    name: /Hold to speak|Starting…|Recording…|Release to cancel/,
  });
}

async function holdAndRelease(pointerId = 1) {
  const button = holdButton();
  fireEvent.pointerDown(button, { button: 0, pointerId });
  await screen.findByText(/Recording… 0:00/);
  fireEvent.pointerUp(button, { button: 0, pointerId });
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
    expect(screen.getByRole('group', { name: 'Examples' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeVisible();
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeVisible();
    expect(screen.queryByText(/Recorded ·/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Play your recording/ })).toBeNull();
    expect(screen.getByText('Round 3')).toBeVisible();
    expect(document.body.textContent).not.toContain('resilient');
    expect(document.body.textContent).not.toContain('A resilient city');
    expect(holder.pause).toHaveBeenCalledOnce();
  });

  it('auto-submits immediately on pointer release without clicking Submit, disables controls while submitting, refreshes counts, and never shows Recorded bar or Hold to re-record', async () => {
    installRecorder(() => clipOutcome(1.8));
    const pendingSubmit = deferredResponse();
    const sent = await openQuestion(speakSubmitRoute(() => pendingSubmit.promise));
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });

    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(button.querySelector('.record-dot')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();

    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

    // Auto-submits immediately on release; while in flight, Hold to speak stays labeled
    // "Hold to speak" and disabled, example controls are disabled, and Submit spins & is disabled.
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hold to re-record' })).toBeNull();
    expect(screen.queryByText(/Recorded ·/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Play your recording/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
    const submitBtn = screen.getByRole('button', { name: 'Submit' });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      pendingSubmit.resolve(resultAnswer({ round: 3 }));
      await Promise.resolve();
    });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hold to re-record' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();

    const fields = formFieldsOf(speakSubmits(sent)[0].body);
    expect(fields.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fields.cardId).toBe('card-1');
    expect(fields.audio).toBeInstanceOf(File);
    expect((fields.audio as File).name).toBe('answer.webm');
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('auto-submits on keyboard Space and Enter hold release and ignores p shortcut', async () => {
    installRecorder(
      () => clipOutcome(1.4),
      () => clipOutcome(1.6),
    );
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '空格自动提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '回车自动提交' })),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );

    // 1. Pressing p does nothing; holding Space auto-submits on keyup.
    await screen.findByText('空格自动提交');
    await userEvent.keyboard('p');
    expect(speakSubmits(sent)).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();

    const button = holdButton();
    fireEvent.keyDown(button, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.keyUp(button, { key: ' ' });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);
    expect(formFieldsOf(speakSubmits(sent)[0].body).audio).toBeInstanceOf(File);
    expect(screen.queryByText(/Recorded ·/)).toBeNull();

    // 2. Focusing Hold to speak and holding Enter auto-submits on keyup.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('回车自动提交');
    const button2 = holdButton();
    button2.focus();
    fireEvent.keyDown(button2, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);
    fireEvent.keyUp(button2, { key: 'Enter' });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(2);
    expect(formFieldsOf(speakSubmits(sent)[1].body).audio).toBeInstanceOf(File);
  });

  it('auto-submits an empty Speak answer on locally silent recording, refreshes counts, and runs word -> example -> auto-advance', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => silentOutcome());
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '静音自动空提交' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind: string; cardId: string; exampleId?: string };
        const url =
          body.kind === 'card-word'
            ? `https://audio.test/word-${body.cardId}.mp3`
            : `https://audio.test/ex-${body.cardId}-${body.exampleId ?? '1'}.mp3`;
        return json(200, { data: { url, expiresAt: futureExpiry(), durationMs: 1 } });
      },
    );
    await screen.findByText('静音自动空提交');
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(1);
    const form = speakSubmits(sent)[0].body as FormData;
    expect(form.get('operationId')).toMatch(/^[0-9a-f-]{36}$/);
    expect(form.get('cardId')).toBe('card-1');
    expect(form.has('audio')).toBe(false);
    expect(Array.from(form.keys())).toEqual(['operationId', 'cardId']);
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));

    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'), {
      timeout: 1500,
    });
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('No reviews due.', {}, { timeout: 1500 })).toBeVisible();
  });

  it('submits an empty Speak answer directly via Submit click or Enter without toast or confirmation, including after failed local prechecks', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const { triggerAutoStop } = installRecorder(
      () => ({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR }),
      () => clipOutcome(1.5),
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

    // 2. After a too-short local precheck: pressing Enter submits empty answer and clears alert.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('空提交二');
    await holdAndRelease();
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(2);
    const secondForm = speakSubmits(sent)[1].body as FormData;
    expect(secondForm.get('cardId')).toBe('card-2');
    expect(secondForm.has('audio')).toBe(false);

    // 3. After a 10s timeout local precheck: clicking Submit sends empty answer and clears alert.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('空提交三');
    const button3 = holdButton();
    fireEvent.pointerDown(button3, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    act(() => {
      triggerAutoStop({ ok: false, reason: 'timeout', message: TIMEOUT_ERROR });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(TIMEOUT_ERROR);

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(3);
    const thirdForm = speakSubmits(sent)[2].body as FormData;
    expect(thirdForm.get('cardId')).toBe('card-3');
    expect(thirdForm.has('audio')).toBe(false);
  });

  it('discards 10s auto-stop recordings while inside bounds (pointer and keyboard) with inline timeout alert, sends no request, and clears on next hold', async () => {
    const { triggerAutoStop } = installRecorder(
      () => clipOutcome(10),
      () => clipOutcome(10),
      () => clipOutcome(1.6),
    );
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));

    // 1. Pointer hold reaches 10s limit inside bounds -> discards and shows TIMEOUT_ERROR.
    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    act(() => {
      triggerAutoStop({ ok: false, reason: 'timeout', message: TIMEOUT_ERROR });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(TIMEOUT_ERROR);
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
    expect(screen.queryByText(/Recorded ·/)).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 2. Keyboard Space hold reaches 10s limit (even if a test controller passes an ok clip to
    // onAutoStop) -> never auto-submits, always discards and displays TIMEOUT_ERROR.
    fireEvent.keyDown(document.body, { key: ' ' });
    await screen.findByText('Recording… 0:00');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => {
      triggerAutoStop(clipOutcome(10));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(TIMEOUT_ERROR);
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 3. Next hold clears the timeout alert and auto-submits cleanly.
    await holdAndRelease(2);
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(1);
    expect(formFieldsOf(speakSubmits(sent)[0].body).audio).toBeInstanceOf(File);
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
    [
      'too short',
      () => ({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR }) as const,
      TOO_SHORT_ERROR,
    ],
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

  it('shows Complete with the target word when a correct Speak answer reaches round 7', async () => {
    installRecorder(() => clipOutcome(1.8));
    await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 7 })));

    await holdAndRelease();

    expect(await screen.findByText('Correct · resilient · Complete')).toBeVisible();
  });

  it('shows a multi-word phrase lemma verbatim on a correct Speak result row without truncation', async () => {
    const phrase = 'take into account';
    installRecorder(() => clipOutcome(1.8));
    await openQuestion(speakSubmitRoute(() => resultAnswer({ answer: phrase, round: 3 })));

    await holdAndRelease();

    const row = await screen.findByText(`Correct · ${phrase} · Next review in 4 days`);
    expect(row).toBeVisible();
    expect(row.className).toContain('bg-soft');
    expect(row.className).toContain('text-xs');
    expect(row.className).not.toContain('truncate');
    expect(row.className).not.toContain('whitespace-nowrap');
  });

  it('shows an incorrect answer with the lemma, locks controls and refreshes counts', async () => {
    installRecorder(() => clipOutcome(1.8));
    const sent = await openQuestion(
      speakSubmitRoute(() => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 })),
    );
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('handles invalid recording without refreshing counts or auto-playing, keeps Hold to speak enabled, and clears warning on next hold with fresh operationId', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(
      () => clipOutcome(1.2),
      () => clipOutcome(1.9),
    );
    let call = 0;
    const sent = await openQuestion(
      speakSubmitRoute(() => {
        call += 1;
        return call === 1 ? speakInvalidAnswer() : resultAnswer({ round: 3 });
      }),
      cardWordUrlRoute(),
    );
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await holdAndRelease();

    const warning = await screen.findByText("Couldn't hear a word. Try again.");
    expect(warning.className).toContain('text-warning');
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
    expect(countRequests(sent)).toHaveLength(1);
    expect(playbackRequests(sent)).toHaveLength(0);

    // Pressing Hold to speak immediately clears the yellow invalid banner and auto-submits on release.
    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 2 });
    expect(screen.queryByText("Couldn't hear a word. Try again.")).toBeNull();
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 2 });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(first.body).operationId).not.toBe(formFieldsOf(second.body).operationId);
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('locks controls when offline (audio and empty submit) and reuses exact payload and operationId on Retry click or Enter', async () => {
    installRecorder(() => clipOutcome(1.8));
    let step = 0;
    const responses: Array<() => Response> = [
      () => noResponse(),
      () => resultAnswer({ round: 3 }),
      () => noResponse(),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => noResponse(),
      () => resultAnswer({ round: 3 }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '断网音频点击重试' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '断网空提交点击重试' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '断网音频回车重试' })),
      ),
      speakSubmitRoute(() => responses[step++]()),
    );

    // 1. Offline audio auto-submit -> Retry button resends audio File with same operationId.
    await screen.findByText('断网音频点击重试');
    await holdAndRelease();
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    const [a1, a2] = speakSubmits(sent);
    expect(formFieldsOf(a1.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(a2.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(a2.body).operationId).toBe(formFieldsOf(a1.body).operationId);

    // 2. Offline empty submit -> Retry button resends empty FormData with same operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('断网空提交点击重试');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    const [, , e1, e2] = speakSubmits(sent);
    expect((e1.body as FormData).has('audio')).toBe(false);
    expect((e2.body as FormData).has('audio')).toBe(false);
    expect(formFieldsOf(e2.body).operationId).toBe(formFieldsOf(e1.body).operationId);

    // 3. Offline audio auto-submit -> Enter resends audio File with same operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('断网音频回车重试');
    await holdAndRelease();
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    const [, , , , k1, k2] = speakSubmits(sent);
    expect(formFieldsOf(k1.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(k2.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(k2.body).operationId).toBe(formFieldsOf(k1.body).operationId);
  });

  it('handles 500/503 recovery: toast Retry reuses exact payload and operationId, Submit/Enter sends fresh empty answer, and Hold dismisses toast & auto-submits fresh recording', async () => {
    installRecorder(
      () => clipOutcome(1.8),
      () => clipOutcome(1.5),
      () => clipOutcome(1.2),
      () => clipOutcome(2.1),
    );
    let step = 0;
    const responses: Array<() => Response> = [
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ round: 3 }),
      () => json(500, errorBody('INTERNAL', true)),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ round: 3 }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '503音频原样重试' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '500空提交原样重试' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '503后改空提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '503后重录自动提交' })),
      ),
      speakSubmitRoute(() => responses[step++]()),
    );

    // 1. 503 on audio auto-submit -> toast Retry resends exact audio File with same operationId.
    await screen.findByText('503音频原样重试');
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    const [r1, r2] = speakSubmits(sent);
    expect(formFieldsOf(r1.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(r2.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(r2.body).operationId).toBe(formFieldsOf(r1.body).operationId);

    // 2. 500 on empty submit -> toast Retry resends empty FormData with same operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('500空提交原样重试');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    const [, , e1, e2] = speakSubmits(sent);
    expect((e1.body as FormData).has('audio')).toBe(false);
    expect((e2.body as FormData).has('audio')).toBe(false);
    expect(formFieldsOf(e2.body).operationId).toBe(formFieldsOf(e1.body).operationId);

    // 3. 503 on audio auto-submit -> clicking Submit (or Enter) sends a fresh empty submission with new operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('503后改空提交');
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    const [, , , , aThenE1, aThenE2] = speakSubmits(sent);
    expect(formFieldsOf(aThenE1.body).audio).toBeInstanceOf(File);
    expect((aThenE2.body as FormData).has('audio')).toBe(false);
    expect(formFieldsOf(aThenE2.body).operationId).not.toBe(formFieldsOf(aThenE1.body).operationId);

    // 4. 503 on audio auto-submit -> pressing Hold to speak immediately dismisses toast and
    // auto-submits the new recording with a fresh operationId.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('503后重录自动提交');
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 2 });
    expect(screen.queryByText("Couldn't save your answer.")).toBeNull();
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 2 });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    const [re1, re2] = speakSubmits(sent).slice(6, 8);
    expect(formFieldsOf(re1.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(re2.body).audio).toBeInstanceOf(File);
    expect(formFieldsOf(re2.body).operationId).not.toBe(formFieldsOf(re1.body).operationId);
  });

  it('dismisses the 503 Retry toast immediately when a new hold enters Starting…', async () => {
    const deferredStart = createDeferred<ActiveRecording>();
    let call = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            stop: () => Promise.resolve(clipOutcome(1.2)),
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
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    expect(button).toHaveTextContent('Starting…');
    expect(screen.queryByText("Couldn't save your answer.")).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(1);

    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve(clipOutcome(2.1)),
        cancel() {},
      });
      await deferredStart.promise;
    });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(2);
    const [first, second] = speakSubmits(sent);
    expect(formFieldsOf(second.body).operationId).not.toBe(formFieldsOf(first.body).operationId);
  });

  it('shows conflict banner with Next on 409 CONFLICT', async () => {
    installRecorder(() => clipOutcome(1.8));
    await openQuestion(speakSubmitRoute(() => json(409, errorBody('CONFLICT'))));

    await holdAndRelease();

    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
  });

  it('shows deleted toast and fetches next question on 404 NOT_FOUND', async () => {
    installRecorder(() => clipOutcome(1.8));
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion()),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => json(404, errorBody('NOT_FOUND'))),
    );
    await screen.findByText(MEANING);

    await holdAndRelease();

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

  it('prevents default on repeated Space keydown events without starting a second recording', async () => {
    let startCalls = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve(clipOutcome(1.5)),
          cancel() {},
        });
      },
    };
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));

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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);
  });

  it('cancels an in-flight or playing Play example when the user starts pointer Hold to speak and auto-submits cleanly', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const warm = vi.fn(() => Promise.resolve());
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      start: () =>
        Promise.resolve({
          stop: () => Promise.resolve(clipOutcome(1.5)),
          cancel() {},
        }),
    };
    let resolvePlayback!: (response: Response) => void;
    let playbackCount = 0;
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '打断加载中例句' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '打断播放中例句' })),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind?: string };
        if (body.kind === 'card-word') {
          return json(503, errorBody('UNAVAILABLE', true));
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
      },
    );

    // 1. While Play example request is still loading: pointer hold aborts it and auto-submits cleanly.
    await screen.findByText('打断加载中例句');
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    // 2. While Play example is actively playing: pointer hold stops playback and auto-submits cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断播放中例句');
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-3.mp3'));
    const pausesBefore = speech.pauseCount;

    fireEvent.pointerDown(holdButton(), { button: 0, pointerId: 2 });
    await screen.findByText('Recording… 0:00');
    expect(speech.pauseCount).toBeGreaterThan(pausesBefore);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warm).not.toHaveBeenCalled();

    fireEvent.pointerUp(holdButton(), { button: 0, pointerId: 2 });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(2);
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
      installRecorder(() => clipOutcome(1.8));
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
      await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

      await leaveAndSettle(pending.resolve, makeResponse());

      expect(screen.queryByText(toastText)).toBeNull();
      expect(nextRequests(sent)).toHaveLength(1);
    },
  );

  it('advances Next with Enter after answered or conflict and auto-submits on Enter hold release without closing on Escape', async () => {
    installRecorder(() => clipOutcome(1.6));
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion()),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '第二题冲突' })),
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    button.blur();
    await userEvent.keyboard('{Enter}');
    await screen.findByText('第二题冲突');
    expect(nextRequests(sent)).toHaveLength(2);

    await holdAndRelease();
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();

    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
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

      const sent = await openQuestion(
        playbackRoute('https://audio.test/ex1.mp3'),
        speakSubmitRoute(() => resultAnswer({ round: 3 })),
      );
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
      const button = screen.getByRole('button', { name: 'Hold to speak' });
      expect(button).toBeEnabled();
      expect(button).not.toHaveAttribute('aria-busy');

      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      expect(start).toHaveBeenCalledTimes(1);
      expect(button).toHaveTextContent('Starting…');
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-busy', 'true');

      await act(async () => {
        pendingWarm.resolve();
        pendingStart.resolve({
          stop: () => Promise.resolve(clipOutcome(1.8)),
          cancel() {},
        });
        await pendingStart.promise;
      });

      expect(await screen.findByText('Recording… 0:00')).toBeVisible();
      fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
      expect(speakSubmits(sent)).toHaveLength(1);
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
          stop: () => Promise.resolve(clipOutcome(1.6)),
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

    // 3. Interrupted by pressing Hold to speak (which auto-submits on release) -> does not warm
    // even if ended fires later.
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-3.mp3'));
    await holdAndRelease();
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();

    // 4. Question locked (answered) -> Play example ends without re-warming.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-4.mp3'));
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();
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
            stop: () => Promise.resolve(clipOutcome(1.5)),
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

      // 1. Invalid verdict does not call suspend or release; release unlocked playback routing.
      fakeSession.session.type = 'auto';
      await holdAndRelease();
      expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();
      expect(suspend).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // 2. Correct verdict suspends mic and restores playback.
      fakeSession.session.type = 'auto';
      await holdAndRelease();
      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');

      // 3. Incorrect verdict on next question suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第二题');
      const suspendsBeforeSecond = suspend.mock.calls.length;
      fakeSession.session.type = 'auto';
      await holdAndRelease();
      expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(suspendsBeforeSecond + 1);
      expect(fakeSession.session.type).toBe('playback');

      // 4. 409 CONFLICT (changed) verdict suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第三题');
      const suspendsBeforeThird = suspend.mock.calls.length;
      fakeSession.session.type = 'auto';
      await holdAndRelease();
      expect(await screen.findByText('This word changed on another device.')).toBeVisible();
      expect(suspend).toHaveBeenCalledTimes(suspendsBeforeThird + 1);
      expect(fakeSession.session.type).toBe('playback');

      // 5. Offline verdict suspends mic and restores playback.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      await screen.findByText('第四题');
      const suspendsBeforeFourth = suspend.mock.calls.length;
      fakeSession.session.type = 'auto';
      await holdAndRelease();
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
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend,
        release,
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve(clipOutcome(1.5)),
            cancel: cancelSpy,
          }),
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

      // Hide tab while recording: cancels silently without posting, releases, and sets playback.
      const button = holdButton();
      fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
      await screen.findByText('Recording… 0:00');
      fakeSession.session.type = 'auto';
      act(() => setDocumentVisibility('hidden'));

      expect(release).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(speakSubmits(sent)).toHaveLength(0);

      // Foreground return stays in playback without auto-warming; Hold to speak is immediately enabled.
      fakeSession.session.type = 'auto';
      act(() => setDocumentVisibility('visible'));
      expect(warm).not.toHaveBeenCalled();
      expect(fakeSession.session.type).toBe('playback');
      expect(screen.getByRole('button', { name: 'Hold to speak' })).toBeEnabled();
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
      expect(speakSubmits(sent)).toHaveLength(0);

      // Auto-submit and advance Next -> suspends on answer/transition without auto-warming or ending session.
      await holdAndRelease(3);
      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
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

  it('shows immediate Starting… feedback on active hold when start() is deferred, blocks controls and Enter, then transitions to Recording… and auto-submits on release', async () => {
    const deferredStart = createDeferred<ActiveRecording>();
    recorderGlobal.__vextoSpeakRecorder = {
      start: () => deferredStart.promise,
    };
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));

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

    // Global Enter while starting must not submit.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(speakSubmits(sent)).toHaveLength(0);

    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve(clipOutcome(2.4)),
        cancel() {},
      });
      await deferredStart.promise;
    });

    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(button.querySelector('.record-dot')).not.toBeNull();
    expect(button).not.toHaveAttribute('aria-busy');

    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);
    expect(formFieldsOf(speakSubmits(sent)[0].body).audio).toBeInstanceOf(File);
  });

  it('clears Starting… immediately, cancels recorder, and reports too-short error on early inside release (pointer and Space) without submitting', async () => {
    const pendingPointer = createDeferred<ActiveRecording>();
    const pendingKey = createDeferred<ActiveRecording>();
    let call = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        call += 1;
        return call === 1 ? pendingPointer.promise : pendingKey.promise;
      },
    };
    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));

    // 1. Early pointer release inside while still Starting…
    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
    expect(button).toHaveTextContent('Starting…');

    fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...center });
    expect(button).toHaveTextContent('Hold to speak');

    const pointerCancel = vi.fn();
    const pointerStop = vi.fn(() => Promise.resolve(clipOutcome(1.9)));
    await act(async () => {
      pendingPointer.resolve({ stop: pointerStop, cancel: pointerCancel });
      await pendingPointer.promise;
    });

    expect(pointerCancel).toHaveBeenCalledOnce();
    expect(pointerStop).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);
    expect(speakSubmits(sent)).toHaveLength(0);

    // 2. Early keyboard Space release while still Starting…
    fireEvent.keyDown(button, { key: ' ' });
    expect(button).toHaveTextContent('Starting…');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.keyUp(button, { key: ' ' });
    expect(button).toHaveTextContent('Hold to speak');

    const keyCancel = vi.fn();
    await act(async () => {
      pendingKey.resolve({
        stop: () => Promise.resolve(clipOutcome(1.5)),
        cancel: keyCancel,
      });
      await pendingKey.promise;
    });

    expect(keyCancel).toHaveBeenCalledOnce();
    expect(await screen.findByRole('alert')).toHaveTextContent(TOO_SHORT_ERROR);
    expect(speakSubmits(sent)).toHaveLength(0);
  });

  it('handles pointer drag-out 12px tolerance, move-back recovery, silent cancel, pointercancel, auto-stop while cancelling, and secondary pointer isolation', async () => {
    const release = vi.fn();
    const cancelSpy = vi.fn();
    const stopSpy = vi.fn(() => Promise.resolve(clipOutcome(2.3)));
    let lastAutoStop: ((outcome: RecordingOutcome) => void) | null = null;
    let deferredStart: ReturnType<typeof createDeferred<ActiveRecording>> | null = null;

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release,
      start(onAutoStop) {
        lastAutoStop = onAutoStop;
        if (deferredStart) {
          const pending = deferredStart;
          deferredStart = null;
          return pending.promise;
        }
        return Promise.resolve({ stop: stopSpy, cancel: cancelSpy });
      },
    };

    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const withinBoundary = { clientX: rect.left - 12, clientY: rect.top - 12 };
    const outsideBoundary = { clientX: center.clientX, clientY: rect.top - 13 };

    // 1. Release outside during Recording… silently cancels (no submit, no alert, no toast).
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

    fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...outsideBoundary });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);
    expect(release).not.toHaveBeenCalled();

    // 2. pointercancel during Recording… silently cancels.
    fireEvent.pointerDown(button, { button: 0, pointerId: 3, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerCancel(button, { pointerId: 3 });
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 3. 10s auto-stop while pointer is outside discards silently (no timeout alert, no submit).
    fireEvent.pointerDown(button, { button: 0, pointerId: 4, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerMove(button, { pointerId: 4, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');

    act(() => {
      lastAutoStop?.({ ok: false, reason: 'timeout', message: TIMEOUT_ERROR });
    });
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 4. Drag outside during Starting… -> Release to cancel -> move back -> drag outside & release.
    const startingDeferred = createDeferred<ActiveRecording>();
    deferredStart = startingDeferred;
    fireEvent.pointerDown(button, { button: 0, pointerId: 5, ...center });
    expect(button).toHaveTextContent('Starting…');
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.pointerMove(button, { pointerId: 5, ...withinBoundary });
    expect(button).toHaveTextContent('Starting…');

    fireEvent.pointerMove(button, { pointerId: 5, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');
    expect(button).not.toHaveAttribute('aria-busy');

    fireEvent.pointerMove(button, { pointerId: 5, ...withinBoundary });
    expect(button).toHaveTextContent('Starting…');
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.pointerMove(button, { pointerId: 5, ...outsideBoundary });
    fireEvent.pointerUp(button, { button: 0, pointerId: 5, ...outsideBoundary });
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();

    const lateCancel = vi.fn();
    await act(async () => {
      startingDeferred.resolve({ stop: stopSpy, cancel: lateCancel });
      await startingDeferred.promise;
    });
    expect(lateCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 5. pointercancel during Starting… silently cancels.
    const cancelDuringStart = createDeferred<ActiveRecording>();
    deferredStart = cancelDuringStart;
    fireEvent.pointerDown(button, { button: 0, pointerId: 6, ...center });
    expect(button).toHaveTextContent('Starting…');
    fireEvent.pointerCancel(button, { pointerId: 6 });
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();

    const lateCancel2 = vi.fn();
    await act(async () => {
      cancelDuringStart.resolve({ stop: stopSpy, cancel: lateCancel2 });
      await cancelDuringStart.promise;
    });
    expect(lateCancel2).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 6. Drag outside then move back inside recovers and auto-submits on release.
    fireEvent.pointerDown(button, { button: 0, pointerId: 7, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerMove(button, { pointerId: 7, ...outsideBoundary });
    expect(button).toHaveTextContent('Release to cancel');
    fireEvent.pointerMove(button, { pointerId: 7, ...withinBoundary });
    expect(button).toHaveTextContent('Recording… 0:00');
    expect(button.querySelector('.record-dot')).not.toBeNull();

    fireEvent.pointerUp(button, { button: 0, pointerId: 7, ...center });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(speakSubmits(sent)).toHaveLength(1);
  });

  it('acquires a fresh live browser stream after slide-out cancel so the second hold auto-submits audio instead of false silence', async () => {
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const originalMediaRecorder = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder');
    const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
    const nowSpy = vi.spyOn(Date, 'now');
    let nowMs = 10_000;
    nowSpy.mockImplementation(() => nowMs);

    try {
      delete recorderGlobal.__vextoSpeakRecorder;
      const tarnishedStreams = new WeakSet<MediaStream>();
      const createdStreams: Array<{ stream: MediaStream; stop: ReturnType<typeof vi.fn> }> = [];

      const getUserMedia = vi.fn(() => {
        const track = {
          readyState: 'live' as MediaStreamTrackState,
          enabled: true,
          muted: false,
          stop: vi.fn(() => {
            track.readyState = 'ended';
          }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
        const stream = { getTracks: () => [track] } as unknown as MediaStream;
        createdStreams.push({ stream, stop: track.stop });
        return Promise.resolve(stream);
      });

      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia },
        configurable: true,
      });

      class FakeAudioContext {
        state: AudioContextState = 'running';
        private attachedStream: MediaStream | null = null;
        resume = vi.fn(() => Promise.resolve());
        close = vi.fn(() => {
          this.state = 'closed';
          if (this.attachedStream) {
            tarnishedStreams.add(this.attachedStream);
          }
          return Promise.resolve();
        });
        createMediaStreamSource = vi.fn((stream: MediaStream) => {
          this.attachedStream = stream;
          return { connect: vi.fn(), disconnect: vi.fn() };
        });
        createAnalyser = vi.fn(() => ({
          fftSize: 2048,
          disconnect: vi.fn(),
          getFloatTimeDomainData: (buffer: Float32Array) => {
            // Reusing a stream tarnished by prior teardown yields all-zero silence; a fresh
            // stream yields audible speech samples.
            const level =
              this.attachedStream && tarnishedStreams.has(this.attachedStream) ? 0 : 0.3;
            buffer.fill(level);
          },
        }));
      }

      class FakeMediaRecorder {
        static isTypeSupported = (mime: string) => mime === 'audio/webm;codecs=opus';
        state: RecordingState = 'inactive';
        mimeType = 'audio/webm;codecs=opus';
        private listeners = new Map<string, Set<(event: { data?: Blob }) => void>>();
        private stream: MediaStream;

        constructor(stream: MediaStream) {
          this.stream = stream;
        }
        addEventListener(type: string, listener: (event: { data?: Blob }) => void) {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(listener);
        }
        removeEventListener(type: string, listener: (event: { data?: Blob }) => void) {
          this.listeners.get(type)?.delete(listener);
        }
        start() {
          this.state = 'recording';
        }
        stop() {
          if (this.state === 'inactive') {
            return;
          }
          this.state = 'inactive';
          tarnishedStreams.add(this.stream);
          const data = new Blob([new Uint8Array([9, 8, 7, 6])], { type: this.mimeType });
          for (const listener of [...(this.listeners.get('dataavailable') ?? [])]) {
            listener({ data });
          }
          for (const listener of [...(this.listeners.get('stop') ?? [])]) {
            listener({});
          }
        }
      }

      Object.defineProperty(globalThis, 'AudioContext', {
        value: FakeAudioContext,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'MediaRecorder', {
        value: FakeMediaRecorder,
        configurable: true,
        writable: true,
      });

      const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
      const button = holdButton();
      const rect = button.getBoundingClientRect();
      const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      const outside = { clientX: center.clientX, clientY: rect.top - 25 };

      // 1. First hold -> slide out -> release outside silently cancels and releases stream 1.
      fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
      await screen.findByText('Recording… 0:00');
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      fireEvent.pointerMove(button, { pointerId: 1, ...outside });
      expect(button).toHaveTextContent('Release to cancel');
      fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...outside });

      expect(button).toHaveTextContent('Hold to speak');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(createdStreams[0].stop).toHaveBeenCalledOnce();
      expect(speakSubmits(sent)).toHaveLength(0);

      // 2. Second hold acquires a brand-new stream 2 and auto-submits audible audio (NOT empty).
      fireEvent.pointerDown(button, { button: 0, pointerId: 2, ...center });
      await screen.findByText('Recording… 0:00');
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      nowMs += 600;
      fireEvent.pointerUp(button, { button: 0, pointerId: 2, ...center });

      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
      expect(speakSubmits(sent)).toHaveLength(1);
      expect(formFieldsOf(speakSubmits(sent)[0].body).audio).toBeInstanceOf(File);
      expect(createdStreams[1].stop).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
      if (originalMediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
      } else {
        Reflect.deleteProperty(navigator, 'mediaDevices');
      }
      if (originalMediaRecorder) {
        Object.defineProperty(globalThis, 'MediaRecorder', originalMediaRecorder);
      } else {
        Reflect.deleteProperty(globalThis, 'MediaRecorder');
      }
      if (originalAudioContext) {
        Object.defineProperty(globalThis, 'AudioContext', originalAudioContext);
      } else {
        Reflect.deleteProperty(globalThis, 'AudioContext');
      }
    }
  });

  it('ignores pointer drag-out during keyboard Space and Enter hold', async () => {
    const warm = vi.fn(() => Promise.resolve());
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      release: vi.fn(),
      start: () =>
        Promise.resolve({
          stop: () => Promise.resolve(clipOutcome(1.7)),
          cancel() {},
        }),
    };
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '空格忽略划出' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '回车忽略划出' })),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );
    await screen.findByText('空格忽略划出');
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('回车忽略划出');
    const button2 = holdButton();
    fireEvent.keyDown(button2, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.pointerMove(button2, { pointerId: 1, ...outside });
    expect(button2).toHaveTextContent('Recording… 0:00');
    fireEvent.keyUp(button2, { key: 'Enter' });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(2);
  });

  it('suppresses late errors and auto-submit when the page hides while active.stop() is settling', async () => {
    const pendingStop = createDeferred<RecordingOutcome>();
    const pendingClipStop = createDeferred<RecordingOutcome>();
    let call = 0;

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release: vi.fn(),
      start() {
        call += 1;
        return Promise.resolve({
          stop: () => (call === 1 ? pendingStop.promise : pendingClipStop.promise),
          cancel() {},
        });
      },
    };

    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
    const button = holdButton();

    // 1. Hide while active.stop() settles with an error -> no alert.
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });

    act(() => setDocumentVisibility('hidden'));
    await act(async () => {
      pendingStop.resolve({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR });
      await pendingStop.promise;
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);

    // 2. Return to foreground; hide while active.stop() settles with a clip -> no auto-submit.
    act(() => setDocumentVisibility('visible'));
    await screen.findByRole('button', { name: 'Hold to speak' });

    fireEvent.pointerDown(button, { button: 0, pointerId: 2 });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 2 });

    act(() => setDocumentVisibility('hidden'));
    await act(async () => {
      pendingClipStop.resolve(clipOutcome(1.5));
      await pendingClipStop.promise;
    });
    expect(speakSubmits(sent)).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancels silently on pointerup at (0, 0) after pointerdown at button center without intermediate pointermove', async () => {
    const cancelSpy = vi.fn();
    const stopSpy = vi.fn(() => Promise.resolve(clipOutcome(2.0)));

    recorderGlobal.__vextoSpeakRecorder = {
      warm: () => Promise.resolve(),
      release: vi.fn(),
      start: () => Promise.resolve({ stop: stopSpy, cancel: cancelSpy }),
    };

    const sent = await openQuestion(speakSubmitRoute(() => resultAnswer({ round: 3 })));
    const button = holdButton();
    const rect = button.getBoundingClientRect();
    const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };

    fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
    await screen.findByText('Recording… 0:00');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(button).toHaveTextContent('Hold to speak');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(speakSubmits(sent)).toHaveLength(0);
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

  it('stops Play example on pagehide, releases mic, and never re-warms on late ended', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const speechPauseSpy = vi.spyOn(speech, 'pause');
    try {
      const warm = vi.fn(() => Promise.resolve());
      const release = vi.fn();
      recorderGlobal.__vextoSpeakRecorder = {
        warm,
        suspend: vi.fn(),
        release,
        start: () =>
          Promise.resolve({
            stop: () => Promise.resolve(clipOutcome(1.8)),
            cancel() {},
          }),
      };

      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));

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
    } finally {
      speechPauseSpy.mockRestore();
    }
  });

  it('cancels an early-released pending getUserMedia before Play example without showing MIC_ACCESS_ERROR or leaking tracks', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const hadMediaRecorder = typeof globalThis.MediaRecorder !== 'undefined';
    try {
      await openQuestion(playbackRoute('https://audio.test/ex1.mp3'));

      delete recorderGlobal.__vextoSpeakRecorder;
      if (!hadMediaRecorder) {
        Object.defineProperty(globalThis, 'MediaRecorder', {
          value: class FakeMediaRecorder {},
          configurable: true,
          writable: true,
        });
      }
      const pendingStream = createDeferred<MediaStream>();
      const getUserMedia = vi.fn(() => pendingStream.promise);
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia },
        configurable: true,
      });

      const track = {
        readyState: 'live' as MediaStreamTrackState,
        enabled: true,
        muted: false,
        stop: vi.fn(() => {
          track.readyState = 'ended';
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const lateStream = { getTracks: () => [track] } as unknown as MediaStream;

      const button = holdButton();
      const rect = button.getBoundingClientRect();
      const center = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      fireEvent.pointerDown(button, { button: 0, pointerId: 1, ...center });
      expect(button).toHaveTextContent('Starting…');
      fireEvent.pointerUp(button, { button: 0, pointerId: 1, ...center });
      expect(button).toHaveTextContent('Hold to speak');
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      await waitFor(() => expect(speech.src).toBe('https://audio.test/ex1.mp3'));

      await act(async () => {
        pendingStream.resolve(lateStream);
        await pendingStream.promise;
        await Promise.resolve();
      });
      expect(track.stop).toHaveBeenCalledOnce();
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
    }
  });

  it('disables SpeechFailureRow Retry while Starting…, Recording…, and submitting so it cannot interrupt capture or submission', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const deferredStart = createDeferred<ActiveRecording>();
    const pendingSubmit = deferredResponse();
    const suspend = vi.fn();
    let playbackAttempt = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      suspend,
      release: vi.fn(),
      start: () => deferredStart.promise,
    };

    const sent = await openQuestion(
      (request) => {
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
      },
      speakSubmitRoute(() => pendingSubmit.promise),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    expect(await screen.findByText("Audio isn't available right now.")).toBeVisible();
    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toBeEnabled();
    expect(suspend).toHaveBeenCalledTimes(1);

    // While Starting…, Retry is disabled.
    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    expect(button).toHaveTextContent('Starting…');
    expect(retryButton).toBeDisabled();
    fireEvent.click(retryButton);
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(sent.filter((request) => request.path === '/api/media/playback')).toHaveLength(1);

    // While Recording…, Retry stays disabled.
    await act(async () => {
      deferredStart.resolve({
        stop: () => Promise.resolve(clipOutcome(1.6)),
        cancel() {},
      });
      await deferredStart.promise;
    });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(retryButton).toBeDisabled();
    fireEvent.click(retryButton);
    expect(suspend).toHaveBeenCalledTimes(1);

    // While auto-submitting, Retry stays disabled.
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));
    expect(retryButton).toBeDisabled();

    // After invalid response, Retry is re-enabled and works normally.
    await act(async () => {
      pendingSubmit.resolve(speakInvalidAnswer());
      await Promise.resolve();
    });
    expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();
    expect(retryButton).toBeEnabled();

    await userEvent.click(retryButton);
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-retry.mp3'));
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it('supports global Space hold-to-record auto-submit, e/ArrowLeft/ArrowRight, ignores p, and advances Next with Enter', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    let startCalls = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve(clipOutcome(1.8)),
          cancel() {},
        });
      },
    };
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

    // Pressing p does nothing.
    await userEvent.keyboard('p');
    expect(speakSubmits(sent)).toHaveLength(0);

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

    // Releasing Space immediately auto-submits.
    fireEvent.keyUp(document.body, { key: ' ' });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);

    // Enter advances Next.
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('does not let global Space hijack Play example, and keeps Enter on Hold to speak as recording', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => clipOutcome(1.5));
    const sent = await openQuestion(
      playbackRoute('https://audio.test/play-btn.mp3'),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );

    const playExample = screen.getByRole('button', { name: 'Play the full example' });
    playExample.focus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/play-btn.mp3'));
    expect(screen.queryByText(/Recording…/)).toBeNull();

    const recordBtn = holdButton();
    recordBtn.focus();
    fireEvent.keyDown(recordBtn, { key: 'Enter' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);
    fireEvent.keyUp(recordBtn, { key: 'Enter' });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(1);
  });

  it('exits Speak on Shift+Escape only and pauses shortcuts during overlays or modifiers', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => clipOutcome(1.5));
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

  it('auto-submits an active global Space recording cleanly on window blur and allows subsequent Space holds on next card', async () => {
    let stopCount = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      start() {
        return Promise.resolve({
          stop: () => {
            stopCount += 1;
            return Promise.resolve(clipOutcome(stopCount === 1 ? 1.4 : 2.1));
          },
          cancel() {},
        });
      },
    };
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '失焦自动提交一' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '失焦自动提交二' })),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
    );
    await screen.findByText('失焦自动提交一');
    (document.activeElement as HTMLElement | null)?.blur();

    fireEvent.keyDown(document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(stopCount).toBe(1);
    expect(speakSubmits(sent)).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('失焦自动提交二');
    (document.activeElement as HTMLElement | null)?.blur();

    fireEvent.keyDown(document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    fireEvent.keyUp(document.body, { key: ' ' });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(stopCount).toBe(2);
    expect(speakSubmits(sent)).toHaveLength(2);
  });

  it('synchronously unlocks both speech audio slots and sets playback audioSession on pointer/keyboard release, empty Submit, Enter, offline Retry, and 503 Retry (and not for Translate)', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      const expectBothUnlocked = (slot0: FakeSpeech, slot1: FakeSpeech) => {
        expect(slot0.playCalls).toEqual(['']);
        expect(slot0.pauseCount).toBe(1);
        expect(slot1.playCalls).toEqual(['']);
        expect(slot1.pauseCount).toBe(1);
        expect(fakeSession.session.type).toBe('playback');
      };

      // 1. Pointer release unlocks both slots synchronously inside pointerup even before active.stop() settles.
      let [slot0, slot1] = installDualSpeechSlots();
      const pendingStop = createDeferred<RecordingOutcome>();
      const releaseSubmit = deferredResponse();
      recorderGlobal.__vextoSpeakRecorder = {
        start: () => Promise.resolve({ stop: () => pendingStop.promise, cancel() {} }),
      };
      await openQuestion(
        speakSubmitRoute(() => releaseSubmit.promise),
        cardWordUrlRoute(),
      );
      const btn1 = holdButton();
      fireEvent.pointerDown(btn1, { button: 0, pointerId: 1 });
      await screen.findByText('Recording… 0:00');
      fakeSession.session.type = 'auto';

      fireEvent.pointerUp(btn1, { button: 0, pointerId: 1 });
      expectBothUnlocked(slot0, slot1);

      await act(async () => {
        pendingStop.resolve(clipOutcome(1.6));
        await pendingStop.promise;
        releaseSubmit.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 2. Keyboard Space release unlocks both slots synchronously inside keyup before active.stop() settles.
      [slot0, slot1] = installDualSpeechSlots();
      const pendingKeyStop = createDeferred<RecordingOutcome>();
      const keyReleaseSubmit = deferredResponse();
      recorderGlobal.__vextoSpeakRecorder = {
        start: () => Promise.resolve({ stop: () => pendingKeyStop.promise, cancel() {} }),
      };
      await openQuestion(
        speakSubmitRoute(() => keyReleaseSubmit.promise),
        cardWordUrlRoute(),
      );
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: ' ' });
      await screen.findByText('Recording… 0:00');
      fakeSession.session.type = 'auto';

      fireEvent.keyUp(document.body, { key: ' ' });
      expectBothUnlocked(slot0, slot1);

      await act(async () => {
        pendingKeyStop.resolve(clipOutcome(1.6));
        await pendingKeyStop.promise;
        keyReleaseSubmit.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 3. Clicking Submit on an unrecorded card unlocks both slots synchronously before POST resolves.
      installRecorder(() => clipOutcome(1.6));
      [slot0, slot1] = installDualSpeechSlots();
      const emptySubmit = deferredResponse();
      await openQuestion(
        speakSubmitRoute(() => emptySubmit.promise),
        cardWordUrlRoute(),
      );
      fakeSession.session.type = 'auto';

      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expectBothUnlocked(slot0, slot1);

      await act(async () => {
        emptySubmit.resolve(resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 4. Pressing Enter to submit empty answer unlocks both slots synchronously before POST resolves.
      [slot0, slot1] = installDualSpeechSlots();
      const enterSubmit = deferredResponse();
      await openQuestion(
        speakSubmitRoute(() => enterSubmit.promise),
        cardWordUrlRoute(),
      );
      fakeSession.session.type = 'auto';
      (document.activeElement as HTMLElement | null)?.blur();

      fireEvent.keyDown(document.body, { key: 'Enter' });
      expectBothUnlocked(slot0, slot1);

      await act(async () => {
        enterSubmit.resolve(resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 5. Offline Retry button and Enter both unlock both slots synchronously before the retried request resolves.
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
      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

      [slot0, slot1] = installDualSpeechSlots();
      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expectBothUnlocked(slot0, slot1);
      await act(async () => {
        offlineRetryBtn.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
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
      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

      [slot0, slot1] = installDualSpeechSlots();
      fakeSession.session.type = 'auto';
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: 'Enter' });
      expectBothUnlocked(slot0, slot1);
      await act(async () => {
        offlineRetryEnter.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 6. 503 toast Retry unlocks both slots synchronously before the retried request resolves.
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
      expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

      [slot0, slot1] = installDualSpeechSlots();
      fakeSession.session.type = 'auto';
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expectBothUnlocked(slot0, slot1);
      await act(async () => {
        toastRetry.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
      cleanup();

      // 7. Translate submits do not unlock either speech slot or request card-word playback.
      [slot0, slot1] = installDualSpeechSlots();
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
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      expect(slot0.playCalls).toEqual([]);
      expect(slot1.playCalls).toEqual([]);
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
            stop: () => Promise.resolve(clipOutcome(1.5)),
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
          banner: 'Correct · resilient · Next review in 4 days',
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
          banner: 'Correct · resilient · Complete',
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

      const expectedButtons = [
        'Close review and return to Vocabulary',
        'Play the full example',
        'Select words for lookup',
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
        fakeSession.session.type = 'auto';
        if (item.record) {
          await holdAndRelease();
        } else {
          await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
        }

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
        ).toEqual(expectedButtons);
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
    installRecorder(() => clipOutcome(1.5));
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

    // invalid
    await holdAndRelease();
    expect(await screen.findByText("Couldn't hear a word. Try again.")).toBeVisible();

    // 500
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    // 503
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

    // NO_RESPONSE (offline)
    await holdAndRelease();
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
    });
    expect(nextRequests(sent)).toHaveLength(1);

    // 409 CONFLICT on a fresh question
    cleanup();
    const sentConflict = await openQuestion(
      speakSubmitRoute(() => outcomes[step++]()),
      cardWordUrlRoute(),
    );
    await holdAndRelease();
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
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
    await waitFor(() => expect(speakSubmits(sentLeft)).toHaveLength(1));
    await leaveAndSettle(pendingSubmit.resolve, resultAnswer({ round: 3 }));

    expect(playbackRequests(sent)).toHaveLength(0);
    expect(playbackRequests(sentConflict)).toHaveLength(0);
    expect(playbackRequests(sentDeleted)).toHaveLength(0);
    expect(playbackRequests(sentLeft)).toHaveLength(0);
    expect(speech.src).toBe('');
  });

  it('degrades silently on word/example failures (skip word -> example, example fail -> 300ms, both fail -> 1.5s) and cancels auto-advance on access errors', async () => {
    installRecorder(() => clipOutcome(1.5));
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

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
      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 200));
    });
    expect(screen.getByText('两段均失败')).toBeVisible();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      await screen.findByText(
        'No reviews due.',
        {},
        { timeout: REVIEW_AUTO_FALLBACK_DELAY_MS + 1000 },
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    await waitFor(() => expect(access1.openSignIn).toHaveBeenCalledOnce());
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_FALLBACK_DELAY_MS + 150));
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
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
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
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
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
    installRecorder(() => clipOutcome(1.5));
    const pendingWord4 = deferredResponse();
    const sent = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '重听按钮取消' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: 'e键取消' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '箭头切例句取消' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '方向键切例句取消' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-5', meaningZh: '横滑取消1.5s' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-6', meaningZh: '答题前切例句' })),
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
    renderWithCache(reviewPage('speak'));

    // 1. Clicking Play example while card-word is playing cancels auto-play & auto-advance.
    await screen.findByText('重听按钮取消');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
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
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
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
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(screen.getByText('箭头切例句取消')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);

    // 4. Pressing ArrowRight while card-word fetch is in flight aborts fetch & cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('方向键切例句取消');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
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
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(screen.getByText('方向键切例句取消')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(4);

    // 5. Horizontal swipe during 1.5 s fallback cancels the fallback timer.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('横滑取消1.5s');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    await waitFor(() =>
      expect(
        playbackRequests(sent).filter((r) => (r.body as { cardId: string }).cardId === 'card-5'),
      ).toHaveLength(2),
    );
    const exampleGroup = screen.getByRole('group', { name: 'Examples' });
    fireEvent.pointerDown(exampleGroup, { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(exampleGroup, { clientX: 100, clientY: 105 });
    expect(screen.getByText('2 / 2')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_FALLBACK_DELAY_MS + 150));
    });
    expect(screen.getByText('横滑取消1.5s')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(5);

    // 6. Pre-submit: switching examples keeps manual Play example playing.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('答题前切例句');
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-example-1-card-6.mp3'));
    const pausesBeforePreSwitch = speech.pauseCount;
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(speech.pauseCount).toBe(pausesBeforePreSwitch);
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
      expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();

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
          await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 120));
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
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => clipOutcome(1.5));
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
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

    act(() => {
      runSignOutCleanups();
    });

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
    expect(screen.queryByText('Correct · resilient · Next review in 4 days')).toBeNull();
  });

  it('cancels post-judgment card-word auto-play when Close is clicked while POST /api/review/speak is in flight', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => clipOutcome(1.5));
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
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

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
    expect(screen.queryByText('Correct · resilient · Next review in 4 days')).toBeNull();
  });

  it('blurs Play example and example carousel buttons on pointer click so Space immediately interrupts loading or playing audio to record, while keyboard activation keeps focus', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const warm = vi.fn(() => Promise.resolve());
    let startCalls = 0;
    recorderGlobal.__vextoSpeakRecorder = {
      warm,
      start() {
        startCalls += 1;
        return Promise.resolve({
          stop: () => Promise.resolve(clipOutcome(1.5)),
          cancel() {},
        });
      },
    };
    let resolvePendingExample!: (response: Response) => void;
    let playbackCount = 0;
    await openSpeak(
      nextRoute(
        () =>
          questionAnswer(
            speakQuestion({
              cardId: 'card-1',
              meaningZh: '失焦测试一',
              examples: [1, 2, 3].map((n) => ({
                id: `example-${n}`,
                segments: [
                  { start: 0, text: 'Example ' },
                  { gap: true },
                  { start: 12, text: ' text.' },
                ],
              })),
            }),
          ),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '失焦测试二' })),
      ),
      speakSubmitRoute(() => resultAnswer({ round: 3 })),
      (request) => {
        if (request.path !== '/api/media/playback') {
          return undefined;
        }
        const body = request.body as { kind?: string };
        if (body.kind === 'card-word') {
          return json(503, errorBody('UNAVAILABLE', true));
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
      },
    );

    // 1. Example carousel buttons blur on pointer click.
    await screen.findByText('失焦测试一');
    const nextButton = screen.getByRole('button', { name: 'Next example' });
    await userEvent.click(nextButton);
    expect(screen.getByText('2 / 3')).toBeVisible();
    expect(document.activeElement).not.toBe(nextButton);

    const prevButton = screen.getByRole('button', { name: 'Previous example' });
    await userEvent.click(prevButton);
    expect(screen.getByText('1 / 3')).toBeVisible();
    expect(document.activeElement).not.toBe(prevButton);

    // 2. Pointer click on Play example while fetch is in flight blurs the button so Space records immediately.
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
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();

    // 3. Pointer click on Play example while playing blurs the button so Space pauses playback and records cleanly.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('失焦测试二');
    const playExample2 = screen.getByRole('button', { name: 'Play the full example' });
    await userEvent.click(playExample2);
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-3.mp3'));
    expect(document.activeElement).not.toBe(playExample2);
    const pausesBeforeRecord = speech.pauseCount;

    fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Recording… 0:00')).toBeVisible();
    expect(speech.pauseCount).toBeGreaterThan(pausesBeforeRecord);
    expect(startCalls).toBe(2);
    expect(warm).not.toHaveBeenCalled();

    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(warm).not.toHaveBeenCalled();

    fireEvent.keyUp(document.activeElement ?? document.body, { key: ' ' });
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();

    // 4. Keyboard activation (detail === 0) retains focus on Play example.
    playExample2.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(playExample2);
  });

  it('clears sent audio from session state on correct, incorrect, and CONFLICT outcomes while retaining sent for offline and 503 Retry', async () => {
    installRecorder(() => clipOutcome(1.6));
    let step = 0;
    const responses: Array<() => Response> = [
      () => resultAnswer({ round: 3 }),
      () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      () => json(409, errorBody('CONFLICT')),
      () => noResponse(),
      () => resultAnswer({ round: 3 }),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => resultAnswer({ round: 3 }),
    ];
    await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '清理正确提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '清理错误提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-3', meaningZh: '清理冲突提交' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-4', meaningZh: '保留断网重试' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-5', meaningZh: '保留503重试' })),
      ),
      speakSubmitRoute(() => responses[step++]()),
    );

    // 1. Correct outcome clears sent.
    await screen.findByText('清理正确提交');
    await holdAndRelease();
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(sessionOf('speak').getState().sent).toBeNull();

    // 2. Incorrect outcome clears sent.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('清理错误提交');
    await holdAndRelease();
    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(sessionOf('speak').getState().sent).toBeNull();

    // 3. 409 CONFLICT outcome clears sent.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('清理冲突提交');
    await holdAndRelease();
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    expect(sessionOf('speak').getState().sent).toBeNull();

    // 4. Offline keeps sent for Retry, then clears sent once Retry succeeds.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('保留断网重试');
    await holdAndRelease();
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(sessionOf('speak').getState().sent).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(sessionOf('speak').getState().sent).toBeNull();

    // 5. 503 UNAVAILABLE keeps sent for toast Retry, then clears sent once Retry succeeds.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('保留503重试');
    await holdAndRelease();
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(sessionOf('speak').getState().sent).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(sessionOf('speak').getState().sent).toBeNull();
  });

  it('seeds verdict audio with zero playback requests, concurrently preloads the selected example on slot 2, and hands off without reassigning src', async () => {
    const [slot0, slot1] = installDualSpeechSlots();
    installRecorder(() => clipOutcome(1.6));
    let verdictIdx = 0;
    const verdicts = [
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-1') }),
      () =>
        resultAnswer({
          result: 'incorrect',
          answer: 'resilient',
          round: 1,
          audio: readyCardAudio('card-2'),
        }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-1', meaningZh: '预签名录音题' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-2', meaningZh: '预签名例句二空提交' })),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => verdicts[verdictIdx++]()),
      cardWordUrlRoute(),
    );

    // 1. Recorded submit: card-word plays on slot 0 while example-1 preloads on slot 1 with 0 fetches.
    await screen.findByText('预签名录音题');
    await holdAndRelease();
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-1-example-1.mp3');
    expect(slot1.loadCount).toBe(1);
    expect(slot1.playCalls).toEqual(['']);
    expect(playbackRequests(sent)).toHaveLength(0);

    const ex1Assignments = slot1.srcAssignments.length;
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-1-example-1.mp3'),
      {
        timeout: 1500,
      },
    );
    expect(slot1.srcAssignments).toHaveLength(ex1Assignments);
    expect(playbackRequests(sent)).toHaveLength(0);

    act(() => slot1.dispatchEvent(new Event('ended')));
    await screen.findByText('预签名例句二空提交', {}, { timeout: 1500 });

    // 2. Empty submit after switching to example 2 preloads example-2 on slot 1 with 0 fetches.
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-2.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-2-example-2.mp3');
    expect(playbackRequests(sent)).toHaveLength(0);

    const ex2Assignments = slot1.srcAssignments.length;
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-2-example-2.mp3'),
      {
        timeout: 1500,
      },
    );
    expect(slot1.srcAssignments).toHaveLength(ex2Assignments);
    expect(playbackRequests(sent)).toHaveLength(0);

    act(() => slot1.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('No reviews due.', {}, { timeout: 1500 })).toBeVisible();
    expect(playbackRequests(sent)).toHaveLength(0);
  });

  it('falls back cleanly on partial/omitted audio, word failure with preloaded slot, and silent preload error', async () => {
    const [slot0, slot1] = installDualSpeechSlots();
    installRecorder(() => clipOutcome(1.6));
    let verdictIdx = 0;
    const verdicts = [
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-word-only', { exampleIds: [] }) }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-ex-only', { word: false }) }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-word-err') }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-preload-err') }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-word-only', meaningZh: '仅词就绪' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-ex-only', meaningZh: '仅例句就绪' })),
        () => questionAnswer(speakQuestion({ cardId: 'card-word-err', meaningZh: '词播错走预载' })),
        () =>
          questionAnswer(
            speakQuestion({ cardId: 'card-preload-err', meaningZh: '预载错静默兜底' }),
          ),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => verdicts[verdictIdx++]()),
      cardWordUrlRoute(),
    );

    // 1. Only audio.word ready: 0 fetches during word playback; falls back to /api/media/playback for example after 300 ms.
    await screen.findByText('仅词就绪');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-word-only.mp3'));
    expect(slot1.src).toBe('');
    expect(playbackRequests(sent)).toHaveLength(0);
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot0.src).toBe('https://audio.test/ex-card-word-only-example-1.mp3'),
      {
        timeout: 1500,
      },
    );
    expect(playbackRequests(sent).map((r) => r.body)).toEqual([
      { kind: 'card-example', cardId: 'card-word-only', exampleId: 'example-1' },
    ]);
    act(() => slot0.dispatchEvent(new Event('ended')));

    // 2. Only audio.examples ready: fetches word, then preloads example on slot 1 with 0 example fetches.
    await screen.findByText('仅例句就绪', {}, { timeout: 1500 });
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-ex-only.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-ex-only-example-1.mp3');
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-ex-only-example-1.mp3'),
      { timeout: 1500 },
    );
    expect(playbackRequests(sent).map((r) => r.body)).toEqual([
      { kind: 'card-example', cardId: 'card-word-only', exampleId: 'example-1' },
      { kind: 'card-word', cardId: 'card-ex-only' },
    ]);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 3. Word playback failure skips straight to the preloaded example on slot 1 with 0 fetches.
    await screen.findByText('词播错走预载', {}, { timeout: 1500 });
    const reqsBeforeWordErr = playbackRequests(sent).length;
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-word-err.mp3'));
    expect(slot1.src).toBe('https://audio.test/ex-card-word-err-example-1.mp3');
    const preloadedAssignments = slot1.srcAssignments.length;
    act(() => slot0.dispatchEvent(new Event('error')));
    await waitFor(() =>
      expect(slot1.playCalls).toContain('https://audio.test/ex-card-word-err-example-1.mp3'),
    );
    expect(slot1.srcAssignments).toHaveLength(preloadedAssignments);
    expect(playbackRequests(sent)).toHaveLength(reqsBeforeWordErr);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 4. Preload error on slot 1 degrades silently without interrupting word, then falls back to fetch.
    await screen.findByText('预载错静默兜底', {}, { timeout: 1500 });
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-preload-err.mp3'));
    expect(slot1.src).toBe('https://audio.test/ex-card-preload-err-example-1.mp3');
    const slot0Pauses = slot0.pauseCount;
    act(() => slot1.dispatchEvent(new Event('error')));
    expect(slot0.pauseCount).toBe(slot0Pauses);
    expect(slot1.preload).toBe('none');
    expect(slot1.src).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot0.src).toBe('https://audio.test/ex-card-preload-err-example-1.mp3'),
      { timeout: 1500 },
    );
    expect(playbackRequests(sent).at(-1)?.body).toEqual({
      kind: 'card-example',
      cardId: 'card-preload-err',
      exampleId: 'example-1',
    });
    act(() => slot0.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('No reviews due.', {}, { timeout: 1500 })).toBeVisible();
  });

  it('aborts and clears slot 2 preload on Next, Enter, Play example, e, example switch, leave, pagehide, and sign-out', async () => {
    const triggers = [
      'next',
      'enter',
      'play-example',
      'key-e',
      'switch-example',
      'leave',
      'pagehide',
      'signout',
    ] as const;

    for (const trigger of triggers) {
      const [slot0, slot1] = installDualSpeechSlots();
      standIn(
        fetchMock,
        nextRoute(
          () => questionAnswer(speakQuestion({ cardId: `card-${trigger}`, meaningZh: '中断预载' })),
          () => noQuestionAnswer(null),
        ),
        speakSubmitRoute(() =>
          resultAnswer({ round: 3, audio: readyCardAudio(`card-${trigger}`) }),
        ),
        cardWordUrlRoute(),
      );
      const { queryClient: client } = renderWithCache(leaveableReviewPage('speak'));
      await screen.findByText('中断预载');
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(slot0.src).toBe(`https://audio.test/word-card-${trigger}.mp3`));
      expect(slot1.preload).toBe('auto');
      expect(slot1.src).toBe(`https://audio.test/ex-card-${trigger}-example-1.mp3`);
      const loadsBefore = slot1.loadCount;

      if (trigger === 'next') {
        await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      } else if (trigger === 'enter') {
        (document.activeElement as HTMLElement | null)?.blur();
        await userEvent.keyboard('{Enter}');
      } else if (trigger === 'play-example') {
        await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      } else if (trigger === 'key-e') {
        (document.activeElement as HTMLElement | null)?.blur();
        await userEvent.keyboard('e');
      } else if (trigger === 'switch-example') {
        await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
      } else if (trigger === 'leave') {
        fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
      } else if (trigger === 'pagehide') {
        act(() => window.dispatchEvent(new Event('pagehide')));
      } else {
        act(() => runSignOutCleanups());
      }

      expect(slot1.preload).toBe('none');
      expect(slot1.src).toBe('');
      expect(slot1.removedAttributes).toContain('src');
      expect(slot1.loadCount).toBeGreaterThan(loadsBefore);
      if (trigger === 'signout') {
        expect(
          client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: `card-${trigger}` })),
        ).toBeUndefined();
      }
      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      stopSpeech();
    }
  });

  it('cancels preloaded slot 2 and auto-advance when another audio takes focus or pauseAllAudio runs during the 300 ms gaps', async () => {
    const [slot0, slot1] = installDualSpeechSlots();
    let verdictIdx = 0;
    const verdicts = [
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-gap-word') }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-gap-pause') }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-gap-example') }),
    ];
    const sent = await openSpeak(
      nextRoute(
        () => questionAnswer(speakQuestion({ cardId: 'card-gap-word', meaningZh: '词后焦点抢占' })),
        () =>
          questionAnswer(speakQuestion({ cardId: 'card-gap-pause', meaningZh: '词后全局暂停' })),
        () =>
          questionAnswer(
            speakQuestion({ cardId: 'card-gap-example', meaningZh: '例句后焦点抢占' }),
          ),
        () => noQuestionAnswer(null),
      ),
      speakSubmitRoute(() => verdicts[verdictIdx++]()),
      cardWordUrlRoute(),
    );

    // 1. After card-word ends (300 ms gap before example), takeAudioFocus(other) immediately
    // releases slot 1 preload and cancels auto-advance without ever pausing other.
    await screen.findByText('词后焦点抢占');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-gap-word.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-gap-word-example-1.mp3');
    const loadsBeforeFocus = slot1.loadCount;
    const slot1PlaysBeforeFocus = slot1.playCalls.length;

    act(() => slot0.dispatchEvent(new Event('ended')));
    const articleHolder = { pause: vi.fn() };
    act(() => takeAudioFocus(articleHolder));

    expect(slot1.preload).toBe('none');
    expect(slot1.src).toBe('');
    expect(slot1.removedAttributes).toContain('src');
    expect(slot1.loadCount).toBe(loadsBeforeFocus + 1);

    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(slot1.playCalls).toHaveLength(slot1PlaysBeforeFocus);
    expect(articleHolder.pause).not.toHaveBeenCalled();
    expect(screen.getByText('词后焦点抢占')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(1);

    // 2. After card-word ends, pauseAllAudio() also releases slot 1 preload and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('词后全局暂停');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-gap-pause.mp3'));
    expect(slot1.preload).toBe('auto');
    const loadsBeforePauseAll = slot1.loadCount;
    const slot1PlaysBeforePauseAll = slot1.playCalls.length;

    act(() => slot0.dispatchEvent(new Event('ended')));
    act(() => pauseAllAudio());

    expect(slot1.preload).toBe('none');
    expect(slot1.src).toBe('');
    expect(slot1.loadCount).toBe(loadsBeforePauseAll + 1);

    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(slot1.playCalls).toHaveLength(slot1PlaysBeforePauseAll);
    expect(screen.getByText('词后全局暂停')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    // 3. After card-example ends (300 ms gap before auto-advance), takeAudioFocus(other) cancels
    // auto-advance so the card stays on screen and other.pause() is never called.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('例句后焦点抢占');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-gap-example.mp3'));
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () =>
        expect(slot1.playCalls).toContain('https://audio.test/ex-card-gap-example-example-1.mp3'),
      { timeout: 1500 },
    );

    act(() => slot1.dispatchEvent(new Event('ended')));
    const resumedArticle = { pause: vi.fn() };
    act(() => takeAudioFocus(resumedArticle));

    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(resumedArticle.pause).not.toHaveBeenCalled();
    expect(screen.getByText('例句后焦点抢占')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
  });
});

describe('the Speak examples', () => {
  const lookUp = vi.fn<(target: LookupTarget) => void>();
  const openSelectionTool = vi.fn<(request: SelectionToolRequest) => void>();
  let removeBridge: () => void = () => undefined;

  beforeEach(() => {
    lookUp.mockReset();
    openSelectionTool.mockReset();
    removeBridge = provideLookup({ lookUp, openSelectionTool });
  });

  afterEach(() => removeBridge());

  const group = () => screen.getByRole('group', { name: 'Examples' });
  const shownText = () => (group().textContent ?? '').replace(/\s+/g, ' ');
  const BLANKED = `A ${' '.repeat(9)} city can adapt to unexpected challenges.`;
  const PLAIN = 'A resilient city can adapt to unexpected challenges.';
  const selectWords = () => screen.getByRole('button', { name: 'Select words for lookup' });

  async function expectExamplesOff() {
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next example' })).toBeDisabled();
    expect(selectWords()).toBeDisabled();

    await userEvent.click(within(group()).getByText('city'));
    await userEvent.keyboard('w');
    await userEvent.keyboard('{ArrowRight}');
    fireEvent.pointerDown(group(), { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(group(), { clientX: 100, clientY: 105 });

    expect(lookUp).not.toHaveBeenCalled();
    expect(openSelectionTool).not.toHaveBeenCalled();
    expect(screen.getByText('1 / 2')).toBeVisible();
  }

  /** Opens a question, moves to the second example when asked, and records one answer. */
  async function recordAnswer(
    verdict: () => Response,
    options: { second?: boolean; routes?: Route[] } = {},
  ) {
    installRecorder(() => clipOutcome(1.8));
    const sent = await openQuestion(speakSubmitRoute(verdict), ...(options.routes ?? []));
    if (options.second) {
      await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    }
    await holdAndRelease();
    return sent;
  }

  it('shows the blanked example with Play example, Select words and 1 / N, without the word', async () => {
    await openQuestion();

    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeVisible();
    expect(selectWords()).toBeEnabled();
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(within(group()).getByRole('img', { name: 'Hidden word' })).toBeInTheDocument();
    expect(document.body.textContent).toContain('city can adapt');
    expect(document.body.textContent).not.toContain('resilient');
    expect(document.body.textContent).not.toContain('A resilient city');
  });

  it('looks up a word beside the blank with the speak-example context', async () => {
    const sent = await openQuestion();

    await userEvent.click(within(group()).getByText('city'));

    expect(lookUp).toHaveBeenCalledWith({
      context: { kind: 'speak-example', cardId: 'card-1', exampleId: 'example-1' },
      contextText: BLANKED,
      selection: { start: 12, end: 16 },
    });
    expect(speakSubmits(sent)).toHaveLength(0);
  });

  it('says to select on one side of the blank and asks nothing when a selection touches it', async () => {
    const sent = await openQuestion();
    const before = within(group()).getByText('A').firstChild as Node;
    const after = within(group()).getByText('city').firstChild as Node;
    const requests = sent.length;

    window.getSelection()?.setBaseAndExtent(before, 0, after, 4);
    document.dispatchEvent(new PointerEvent('pointerup'));

    expect(await screen.findByText('Select words on one side of the blank.')).toBeVisible();
    expect(lookUp).not.toHaveBeenCalled();
    expect(sent).toHaveLength(requests);
    window.getSelection()?.removeAllRanges();
  });

  it('opens the selection tool with the choosable parts from the button and from w', async () => {
    await openQuestion();

    await userEvent.click(selectWords());
    await userEvent.keyboard('w');

    expect(openSelectionTool).toHaveBeenCalledTimes(2);
    expect(openSelectionTool).toHaveBeenLastCalledWith(
      expect.objectContaining({
        anchor: selectWords(),
        context: {
          kind: 'example',
          lookup: { kind: 'speak-example', cardId: 'card-1', exampleId: 'example-1' },
          text: BLANKED,
          segments: [
            { start: 0, text: 'A ' },
            { start: 11, text: ' city can adapt to unexpected challenges.' },
          ],
        },
      }),
    );

    const layer = document.createElement('div');
    layer.setAttribute('data-lookup-layer', '');
    document.body.append(layer);
    openSelectionTool.mockReset();
    await userEvent.keyboard('w');
    layer.remove();
    expect(openSelectionTool).not.toHaveBeenCalled();
  });

  it('turns lookups, Select words, w, arrows, swipe and Play example off while Starting…', async () => {
    const deferredStart = createDeferred<ActiveRecording>();
    recorderGlobal.__vextoSpeakRecorder = { start: () => deferredStart.promise };
    await openQuestion();

    fireEvent.pointerDown(holdButton(), { button: 0, pointerId: 1 });
    expect(holdButton()).toHaveTextContent('Starting…');

    await expectExamplesOff();
  });

  it('turns lookups, Select words, w, arrows, swipe and Play example off while Recording…', async () => {
    installRecorder(() => clipOutcome(1.8));
    await openQuestion();

    fireEvent.pointerDown(holdButton(), { button: 0, pointerId: 1 });
    await screen.findByText(/Recording… 0:00/);

    await expectExamplesOff();
  });

  it('turns lookups, Select words, w, arrows, swipe and Play example off while sending', async () => {
    installRecorder(() => clipOutcome(1.8));
    const pending = deferredResponse();
    const sent = await openQuestion(speakSubmitRoute(() => pending.promise));

    await holdAndRelease();
    await waitFor(() => expect(speakSubmits(sent)).toHaveLength(1));

    await expectExamplesOff();
    await act(async () => {
      pending.resolve(resultAnswer());
      await Promise.resolve();
    });
  });
  it('restores the full plain text after a correct answer, keeps the example and looks up with vocabulary-example', async () => {
    await recordAnswer(() => resultAnswer({ round: 3 }), { second: true });

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(within(group()).queryByRole('img', { name: 'Hidden word' })).toBeNull();
    expect(group().querySelector('mark')).toBeNull();
    expect(shownText()).toContain('She remained resilient during a difficult first year abroad.');

    await userEvent.click(within(group()).getByText('resilient'));
    expect(lookUp).toHaveBeenCalledWith({
      context: { kind: 'vocabulary-example', cardId: 'card-1', exampleId: 'example-2' },
      contextText: 'She remained resilient during a difficult first year abroad.',
      selection: { start: 13, end: 22 },
    });

    await userEvent.click(screen.getByRole('button', { name: 'Previous example' }));
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(shownText()).toContain(PLAIN);

    await userEvent.keyboard('w');
    expect(openSelectionTool).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: {
          kind: 'example',
          lookup: { kind: 'vocabulary-example', cardId: 'card-1', exampleId: 'example-1' },
          text: PLAIN,
        },
      }),
    );
  });

  it('restores the full plain text after an incorrect answer and looks up with vocabulary-example', async () => {
    await recordAnswer(() => resultAnswer({ result: 'incorrect', round: 1 }));

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
    expect(within(group()).queryByRole('img', { name: 'Hidden word' })).toBeNull();
    expect(shownText()).toContain(PLAIN);

    await userEvent.click(within(group()).getByText('resilient'));
    expect(lookUp).toHaveBeenCalledWith({
      context: { kind: 'vocabulary-example', cardId: 'card-1', exampleId: 'example-1' },
      contextText: PLAIN,
      selection: { start: 2, end: 11 },
    });

    await userEvent.click(selectWords());
    expect(openSelectionTool).toHaveBeenCalledOnce();
  });

  it('keeps the blanked examples when a replayed verdict carries no examples', async () => {
    await recordAnswer(() => resultAnswer({ round: 3, examples: undefined }));

    expect(await screen.findByText('Correct · resilient · Next review in 4 days')).toBeVisible();
    expect(within(group()).getByRole('img', { name: 'Hidden word' })).toBeInTheDocument();
    expect(shownText()).toContain('city can adapt');
    expect(group()).not.toHaveTextContent('resilient');
  });

  it.each([
    ['invalid', () => speakInvalidAnswer(), "Couldn't hear a word. Try again."],
    ['offline', () => noResponse(), 'Not saved. Reconnect to check the result.'],
    ['changed', () => json(409, errorBody('CONFLICT')), 'This word changed on another device.'],
    ['failed', () => json(500, errorBody('INTERNAL', true)), "Couldn't save your answer."],
  ])('keeps the example blanked after a %s answer', async (_name, verdict, notice) => {
    await recordAnswer(verdict);

    expect(await screen.findByText(notice)).toBeVisible();
    expect(within(group()).getByRole('img', { name: 'Hidden word' })).toBeInTheDocument();
    expect(group()).not.toHaveTextContent('resilient');

    await userEvent.click(within(group()).getByText('city'));
    expect(lookUp).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { kind: 'speak-example', cardId: 'card-1', exampleId: 'example-1' },
      }),
    );
  });

  describe('after judging', () => {
    const unavailable: Route = (request) =>
      request.path === '/api/media/playback'
        ? json(503, errorBody('UNAVAILABLE', true))
        : undefined;

    async function judged() {
      installDualSpeechSlots();
      const sent = await recordAnswer(() => resultAnswer({ round: 3 }), { routes: [unavailable] });
      await screen.findByText('Correct · resilient · Next review in 4 days');
      return sent;
    }

    const waitPastFallback = () =>
      act(async () => {
        await new Promise((done) => setTimeout(done, REVIEW_AUTO_FALLBACK_DELAY_MS + 200));
      });

    it('advances on its own when nothing is opened', async () => {
      const sent = await judged();

      await waitFor(() => expect(nextRequests(sent)).toHaveLength(2), { timeout: 3000 });
    });

    it.each([
      ['tapping a word', () => userEvent.click(within(group()).getByText('resilient'))],
      ['the Select words button', () => userEvent.click(selectWords())],
      ['the w shortcut', () => userEvent.keyboard('w')],
    ])('stops the auto-advance when %s opens a lookup', async (_name, open) => {
      const sent = await judged();

      await open();
      await waitPastFallback();

      expect(nextRequests(sent)).toHaveLength(1);
      expect(screen.getByText(MEANING)).toBeVisible();
    });
  });
});
