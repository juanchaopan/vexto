// The Speak review (.docs/design/screens.md, 复习 and Speak, screens 73–80) against stand-ins for
// the review endpoints and a deterministic recorder controller: the meaning, part of speech,
// example audio switcher without leaking text or lemma, hold-to-speak (pointer and keyboard),
// local precheck failures, recording playback, correct/incorrect/complete/invalid verdicts,
// offline and 503 retries reusing operationId, conflict, deleted card, and closing back.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { takeAudioFocus } from '../../../lib/ui/audio-focus.ts';
import { setSpeechElementFactory, type SpeechElement } from '../../../lib/ui/speech-audio.ts';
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
  MIC_ACCESS_ERROR,
  NO_SPEECH_ERROR,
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
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/speak',
  useRouter: () => router,
}));

class FakeSpeech extends EventTarget implements SpeechElement {
  src = '';
  play(): Promise<void> {
    return Promise.resolve();
  }
  pause(): void {}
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

beforeEach(() => {
  fetchMock.mockReset();
  router.replace.mockReset();
  router.back.mockReset();
  clearVocabularyReturn();
  delete recorderGlobal.__vextoSpeakRecorder;
});

afterEach(() => {
  delete recorderGlobal.__vextoSpeakRecorder;
  act(() => dismissToast());
  cleanup();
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
  return screen.getByRole('button', { name: /Hold to speak|Hold to re-record|Recording…/ });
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

  it('asks for a recording before sending anything', async () => {
    const sent = await openQuestion();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Hold the button to record your answer.')).toBeVisible();
    expect(speakSubmits(sent)).toHaveLength(0);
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

  it('cancels an in-flight Play example request when the user starts recording', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    installRecorder(() => ({ ok: true, clip: makeClip(1.5) }));
    let resolvePlayback!: (response: Response) => void;
    await openQuestion((request) =>
      request.path === '/api/media/playback'
        ? new Promise<Response>((resolve) => {
            resolvePlayback = resolve;
          })
        : undefined,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(resolvePlayback).toBeDefined());

    const button = holdButton();
    fireEvent.pointerDown(button, { button: 0, pointerId: 1 });
    await screen.findByText('Recording… 0:00');

    await act(async () => {
      resolvePlayback(
        json(200, { data: { url: 'https://audio.test/ex1.mp3', expiresAt: '', durationMs: 1 } }),
      );
      await Promise.resolve();
    });

    expect(speech.src).toBe('');
    fireEvent.pointerUp(button, { button: 0, pointerId: 1 });
    expect(await screen.findByText('Recorded · 1.5s')).toBeVisible();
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
});
