'use client';

// The Speak question (.docs/design/screens.md, Speak, screens 73–80, 91–92, and 94): the Chinese
// meaning in large type, the part of speech, `Play example` with the Select words button, the
// examples with a blank for the target word and the arrows with `1 / N`, a hold-to-speak button
// (pointer and Space/Enter) with neutral-gray `Starting…` feedback during capture startup, live
// pulsing red dot and timer while recording, pointer drag-out-to-cancel beyond a 12px tolerance,
// automatic submission on release (with synchronous speech audio unlock and empty
// auto-submission when locally silent), 10-second timeout discard with inline prompt,
// playback-first microphone suspension with silent post-playback warm-up, and an inline alert
// row for microphone or local precheck errors. Words on either side of a blank can be looked up
// (also with Select words and `w`); a selection that reaches into a blank says
// `Select words on one side of the blank.` and asks nothing. Starting, recording and sending
// turn off Play example, the arrows, the swipe, lookups and Select words. Once the answer is
// judged the examples become their plain texts (no blanks, no highlight), every word can be
// looked up, the shown example stays; an invalid, offline, changed or failed submit keeps the
// blanks.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { pauseAllAudio } from '../../../lib/ui/audio-focus.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { ExampleCarousel, type CarouselExample } from '../../../lib/ui/example-carousel.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasOpenOverlay,
  isInteractiveTarget,
  isPageShortcutIgnored,
  isPlainKey,
} from '../../../lib/ui/keyboard.ts';
import { useLookupBridge, type ExampleLookupContext } from '../../../lib/ui/lookup-bridge.ts';
import { onSignOut } from '../../../lib/ui/sign-out-cleanup.ts';
import { unlockDualSpeechAudio, useSpeech, type Speech } from '../../../lib/ui/speech-audio.ts';
import { SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import { showToast } from '../../../lib/ui/toast.tsx';
import { useDocumentKey, useDocumentKeyDown } from '../../../lib/ui/use-document-key.ts';
import { standInText, touchesGap } from '../domain/cloze.ts';
import { PlayExampleButton } from './play-example-button.tsx';
import type { SpeakQuestion } from './review-api.ts';
import { cancelReviewAutoAdvance } from './review-auto-advance.ts';
import {
  enterSpeakRecording,
  failSpeakRecording,
  isLocked,
  isSpeakBusy,
  prepareSpeakRecording,
  sessionOf,
  showExample,
  stopSpeakRecording,
  useSession,
  type Outcome,
} from './review-session.ts';
import { handleExampleNavigationKey, playExampleAudio } from './review-shortcuts.ts';
import type { SpeakSubmitPayload } from './review-submit.ts';
import { SelectWordsButton } from './select-words-button.tsx';
import { choosableParts, HIDDEN_WORD } from './spell-prompt.tsx';
import {
  isSpeakMicrophoneSessionActive,
  MIC_ACCESS_ERROR,
  startSpeakRecording,
  suspendSpeakMicrophoneForPlayback,
  TIMEOUT_ERROR,
  TOO_SHORT_ERROR,
  warmSpeakMicrophone,
  type ActiveRecording,
  type RecordingOutcome,
} from './speak-recorder.ts';

const TIMER_INTERVAL_MS = 100;
const CANCEL_TOLERANCE_PX = 12;

function formatElapsed(seconds: number): string {
  return `0:${String(seconds).padStart(2, '0')}`;
}

function isWithinCancelBoundary(rect: DOMRect, clientX: number, clientY: number): boolean {
  return (
    clientX >= rect.left - CANCEL_TOLERANCE_PX &&
    clientX <= rect.right + CANCEL_TOLERANCE_PX &&
    clientY >= rect.top - CANCEL_TOLERANCE_PX &&
    clientY <= rect.bottom + CANCEL_TOLERANCE_PX
  );
}

function capturePointer(target: HTMLButtonElement, pointerId: number): void {
  try {
    target.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic pointer events in tests may not have an active pointer ID to capture.
  }
}

type ShownExamples = {
  /** Whether the examples are the plain texts of a judged answer rather than the blanked ones. */
  restored: boolean;
  examples: CarouselExample[];
};

/** The blanked examples of the question, or their plain texts once the answer is judged. */
function shownExamples(question: SpeakQuestion, outcome: Outcome | null): ShownExamples {
  const plain = outcome?.kind === 'answered' ? outcome.result.examples : undefined;
  if (plain) {
    return {
      restored: true,
      examples: plain.map((example) => ({ id: example.id, text: example.text, targetRanges: [] })),
    };
  }
  return {
    restored: false,
    examples: question.examples.map((example) => ({
      id: example.id,
      text: standInText(example.segments),
      targetRanges: [],
      segments: example.segments,
    })),
  };
}

type SpeakExamples = {
  shownIndex: number;
  shownId: string | undefined;
  canOpenSelection: boolean;
  openSelectionFromButton: () => void;
  selectWordsRef: RefObject<HTMLButtonElement | null>;
  carousel: ReactNode;
};

type SpeakExamplesOptions = {
  question: SpeakQuestion;
  speech: Speech;
  disabled: boolean;
};

function useSpeakExamples({ question, speech, disabled }: SpeakExamplesOptions): SpeakExamples {
  const bridge = useLookupBridge();
  const index = useSession('speak', (session) => session.exampleIndex);
  const outcome = useSession('speak', (session) => session.outcome);
  const selectWordsRef = useRef<HTMLButtonElement>(null);
  const { restored, examples } = shownExamples(question, outcome);
  const shownIndex = Math.min(index, Math.max(0, examples.length - 1));
  const shown = examples[shownIndex];
  const lookupOf = useCallback(
    (exampleId: string): ExampleLookupContext => ({
      kind: restored ? 'vocabulary-example' : 'speak-example',
      cardId: question.cardId,
      exampleId,
    }),
    [question.cardId, restored],
  );
  const openSelection = useCallback(
    (anchor: HTMLElement) => {
      const blanked = question.examples[shownIndex];
      if (!shown || disabled) {
        return;
      }
      cancelReviewAutoAdvance({ stopAudio: true });
      bridge?.openSelectionTool({
        anchor,
        context: {
          kind: 'example',
          lookup: lookupOf(shown.id),
          text: shown.text,
          ...(restored || !blanked ? {} : { segments: choosableParts(blanked.segments) }),
        },
      });
    },
    [bridge, disabled, lookupOf, question.examples, restored, shown, shownIndex],
  );
  const openSelectionFromButton = useCallback(() => {
    if (selectWordsRef.current) {
      openSelection(selectWordsRef.current);
    }
  }, [openSelection]);

  const carousel = shown ? (
    <ExampleCarousel
      examples={examples}
      index={shownIndex}
      disabled={disabled}
      blurArrowsOnPointerClick
      onIndexChange={(next) => showExample('speak', next)}
      onLookUp={
        disabled
          ? undefined
          : (example, range) => {
              cancelReviewAutoAdvance({ stopAudio: true });
              if (touchesGap(example.segments ?? [], [range.start, range.end])) {
                showToast(HIDDEN_WORD);
                return;
              }
              bridge?.lookUp({
                context: lookupOf(example.id),
                contextText: example.text,
                selection: range,
              });
            }
      }
      lead={
        <PlayExampleButton
          speech={speech}
          cardId={question.cardId}
          exampleId={shown.id}
          disabled={disabled}
        />
      }
      controls={
        <SelectWordsButton
          buttonRef={selectWordsRef}
          disabled={!bridge || disabled}
          onOpen={openSelection}
        />
      }
    />
  ) : null;

  return {
    shownIndex,
    shownId: shown?.id,
    canOpenSelection: Boolean(bridge && shown),
    openSelectionFromButton,
    selectWordsRef,
    carousel,
  };
}
type HoldSource = 'pointer' | 'keyboard';
type SpeakKeyboardKey = ' ' | 'Enter';

type HoldState = {
  source: HoldSource | null;
  keyboardKey: SpeakKeyboardKey | null;
  pointerId: number | null;
  pointerDownHadCoords: boolean;
  cancelling: boolean;
  releaseRequested: boolean;
  finishing: boolean;
  abort: AbortController | null;
  recording: ActiveRecording | null;
  token: number;
  timer: ReturnType<typeof setInterval> | null;
};

type HoldCallbacks = {
  setElapsedSeconds: (seconds: number) => void;
  setCancelling: (cancelling: boolean) => void;
  onAutoSubmit: (payload: SpeakSubmitPayload) => void;
};

function createHoldState(): HoldState {
  return {
    source: null,
    keyboardKey: null,
    pointerId: null,
    pointerDownHadCoords: false,
    cancelling: false,
    releaseRequested: false,
    finishing: false,
    abort: null,
    recording: null,
    token: 0,
    timer: null,
  };
}

function clearHoldTimer(state: HoldState): void {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

function resetHold(state: HoldState): void {
  clearHoldTimer(state);
  state.source = null;
  state.keyboardKey = null;
  state.pointerId = null;
  state.pointerDownHadCoords = false;
  state.cancelling = false;
  state.releaseRequested = false;
  state.finishing = false;
  state.abort = null;
  state.recording = null;
}

function isSpeakUnavailableNow(): boolean {
  const session = sessionOf('speak').getState();
  return !session.active || isLocked(session);
}

function deliverOutcome(
  state: HoldState,
  token: number,
  outcome: RecordingOutcome,
  callbacks: HoldCallbacks,
): void {
  if (isSpeakUnavailableNow() || state.token !== token) {
    return;
  }
  state.token += 1;
  resetHold(state);
  callbacks.setElapsedSeconds(0);
  callbacks.setCancelling(false);
  if (outcome.ok) {
    stopSpeakRecording();
    callbacks.onAutoSubmit(
      outcome.kind === 'clip'
        ? { audio: outcome.clip.blob, mimeType: outcome.clip.mimeType }
        : null,
    );
    return;
  }
  failSpeakRecording(outcome.message);
}

function finishHold(
  state: HoldState,
  active: ActiveRecording,
  token: number,
  callbacks: HoldCallbacks,
): void {
  resetHold(state);
  state.finishing = true;
  // Stop samples and closes the audio meter synchronously before unlocking both speech playback
  // slots inside the release gesture so audio session routing cannot corrupt the last silence
  // reading.
  const stopPromise = active.stop();
  unlockDualSpeechAudio();
  void stopPromise.then(
    (outcome) => deliverOutcome(state, token, outcome, callbacks),
    () =>
      deliverOutcome(
        state,
        token,
        { ok: false, reason: 'mic', message: MIC_ACCESS_ERROR },
        callbacks,
      ),
  );
}

function startActiveHold(
  state: HoldState,
  active: ActiveRecording,
  token: number,
  callbacks: HoldCallbacks,
): void {
  if (isSpeakUnavailableNow() || state.token !== token) {
    active.cancel();
    return;
  }
  state.abort = null;
  if (state.releaseRequested) {
    active.cancel();
    deliverOutcome(
      state,
      token,
      { ok: false, reason: 'too-short', message: TOO_SHORT_ERROR },
      callbacks,
    );
    return;
  }
  state.recording = active;
  const startedAt = Date.now();
  callbacks.setElapsedSeconds(0);
  enterSpeakRecording();
  state.timer = setInterval(() => {
    callbacks.setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
  }, TIMER_INTERVAL_MS);
}

function cancelHoldState(state: HoldState, callbacks: HoldCallbacks): void {
  const active = state.recording;
  const hasActiveHold =
    state.source !== null ||
    active !== null ||
    state.abort !== null ||
    state.releaseRequested ||
    state.finishing ||
    isSpeakBusy(sessionOf('speak').getState());
  if (!hasActiveHold) {
    return;
  }
  state.token += 1;
  state.abort?.abort();
  active?.cancel();
  resetHold(state);
  callbacks.setElapsedSeconds(0);
  callbacks.setCancelling(false);
  stopSpeakRecording();
}

function beginHoldState(
  state: HoldState,
  source: HoldSource,
  pointerId: number | null,
  pointerDownHadCoords: boolean,
  keyboardKey: SpeakKeyboardKey | null,
  speech: Speech,
  callbacks: HoldCallbacks,
  cancelHold: () => void,
): void {
  clearHoldTimer(state);
  state.abort?.abort();
  const abort = new AbortController();
  const token = state.token + 1;
  state.token = token;
  state.source = source;
  state.keyboardKey = keyboardKey;
  state.pointerId = pointerId;
  state.pointerDownHadCoords = pointerDownHadCoords;
  state.cancelling = false;
  state.releaseRequested = false;
  state.finishing = false;
  state.abort = abort;
  state.recording = null;
  callbacks.setElapsedSeconds(0);
  callbacks.setCancelling(false);
  speech.stop();
  pauseAllAudio();
  prepareSpeakRecording();

  const onAutoStop = (outcome: RecordingOutcome) => {
    if (state.token === token && state.cancelling) {
      cancelHold();
      return;
    }
    deliverOutcome(
      state,
      token,
      { ok: false, reason: 'timeout', message: !outcome.ok ? outcome.message : TIMEOUT_ERROR },
      callbacks,
    );
  };

  void startSpeakRecording(onAutoStop, abort.signal).then(
    (active) => startActiveHold(state, active, token, callbacks),
    (error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : MIC_ACCESS_ERROR;
      deliverOutcome(state, token, { ok: false, reason: 'mic', message }, callbacks);
    },
  );
}

function endHoldState(state: HoldState, source: HoldSource, callbacks: HoldCallbacks): void {
  if (state.source !== source) {
    return;
  }
  if (state.recording) {
    state.cancelling = false;
    callbacks.setCancelling(false);
    finishHold(state, state.recording, state.token, callbacks);
    return;
  }
  state.releaseRequested = true;
  state.source = null;
  state.keyboardKey = null;
  state.pointerId = null;
  state.pointerDownHadCoords = false;
  state.cancelling = false;
  callbacks.setCancelling(false);
  stopSpeakRecording();
}

function endKeyboardHoldState(
  state: HoldState,
  key: SpeakKeyboardKey,
  callbacks: HoldCallbacks,
): boolean {
  if (state.source !== 'keyboard' || state.keyboardKey !== key) {
    return false;
  }
  endHoldState(state, 'keyboard', callbacks);
  return true;
}

function movePointerHoldState(
  state: HoldState,
  event: PointerEvent<HTMLButtonElement>,
  setCancelling: (cancelling: boolean) => void,
): void {
  if (state.source !== 'pointer' || state.pointerId !== event.pointerId) {
    return;
  }
  const outside = !isWithinCancelBoundary(
    event.currentTarget.getBoundingClientRect(),
    event.clientX,
    event.clientY,
  );
  if (state.cancelling !== outside) {
    state.cancelling = outside;
    setCancelling(outside);
  }
}

function isPointerReleaseOutside(
  state: HoldState,
  event: PointerEvent<HTMLButtonElement>,
): boolean {
  // Synthetic pointer events without coordinates leave clientX/clientY at 0 on both down and up
  // and rely on tracked move state; real presses re-check the release point against the boundary.
  const hasCoordinates = event.clientX !== 0 || event.clientY !== 0 || state.pointerDownHadCoords;
  return hasCoordinates
    ? !isWithinCancelBoundary(
        event.currentTarget.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
    : state.cancelling;
}

function useHoldLifecycle(
  holdRef: { current: HoldState },
  locked: boolean,
  cancelHold: () => void,
  endHold: (source: HoldSource) => void,
): void {
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        cancelHold();
      }
    };
    const onWindowBlur = () => {
      if (holdRef.current.source === 'keyboard') {
        endHold('keyboard');
      }
    };
    const offSignOut = onSignOut(cancelHold);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', cancelHold);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      offSignOut();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', cancelHold);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [cancelHold, endHold, holdRef]);

  useEffect(() => {
    if (locked) {
      cancelHold();
    }
  }, [cancelHold, locked]);

  useEffect(() => {
    const state = holdRef.current;
    return () => {
      state.token += 1;
      state.abort?.abort();
      state.recording?.cancel();
      resetHold(state);
    };
  }, [holdRef]);
}

function useHoldCallbacks(
  setElapsedSeconds: (seconds: number) => void,
  setCancelling: (cancelling: boolean) => void,
  onAutoSubmit: (payload: SpeakSubmitPayload) => void,
): HoldCallbacks {
  const onAutoSubmitRef = useRef(onAutoSubmit);
  useEffect(() => {
    onAutoSubmitRef.current = onAutoSubmit;
  }, [onAutoSubmit]);
  return useMemo(
    () => ({
      setElapsedSeconds,
      setCancelling,
      onAutoSubmit: (payload: SpeakSubmitPayload) => onAutoSubmitRef.current(payload),
    }),
    [setCancelling, setElapsedSeconds],
  );
}

function usePointerHoldHandlers(
  holdRef: { current: HoldState },
  setCancelling: (cancelling: boolean) => void,
  cancelHold: () => void,
  endHold: (source: HoldSource) => void,
) {
  const movePointerHold = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      movePointerHoldState(holdRef.current, event, setCancelling);
    },
    [holdRef, setCancelling],
  );

  const finishPointerHold = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      const state = holdRef.current;
      if (state.source !== 'pointer' || state.pointerId !== event.pointerId) {
        return;
      }
      if (isPointerReleaseOutside(state, event)) {
        cancelHold();
        return;
      }
      endHold('pointer');
    },
    [cancelHold, endHold, holdRef],
  );

  const cancelPointerHold = useCallback(
    (pointerId: number) => {
      const state = holdRef.current;
      if (state.source === 'pointer' && state.pointerId === pointerId) {
        cancelHold();
      }
    },
    [cancelHold, holdRef],
  );

  return { movePointerHold, finishPointerHold, cancelPointerHold };
}

function useHoldRecorder(
  locked: boolean,
  speech: Speech,
  onAutoSubmit: (payload: SpeakSubmitPayload) => void,
) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const holdRef = useRef<HoldState>(createHoldState());
  const callbacks = useHoldCallbacks(setElapsedSeconds, setCancelling, onAutoSubmit);

  const cancelHold = useCallback(() => {
    cancelHoldState(holdRef.current, callbacks);
  }, [callbacks]);

  const beginHold = useCallback(
    (
      source: HoldSource,
      pointerId: number | null,
      pointerDownHadCoords = false,
      keyboardKey: SpeakKeyboardKey | null = null,
    ): boolean => {
      const state = holdRef.current;
      if (locked || isSpeakUnavailableNow() || state.source !== null || state.finishing) {
        return false;
      }
      beginHoldState(
        state,
        source,
        pointerId,
        pointerDownHadCoords,
        keyboardKey,
        speech,
        callbacks,
        cancelHold,
      );
      return true;
    },
    [callbacks, cancelHold, locked, speech],
  );

  const beginKeyboardHold = useCallback(
    (key: SpeakKeyboardKey): boolean => beginHold('keyboard', null, false, key),
    [beginHold],
  );

  const endHold = useCallback(
    (source: HoldSource) => {
      endHoldState(holdRef.current, source, callbacks);
    },
    [callbacks],
  );

  const endKeyboardHold = useCallback(
    (key: SpeakKeyboardKey): boolean => endKeyboardHoldState(holdRef.current, key, callbacks),
    [callbacks],
  );

  const pointerHandlers = usePointerHoldHandlers(holdRef, setCancelling, cancelHold, endHold);
  useHoldLifecycle(holdRef, locked, cancelHold, endHold);

  return {
    elapsedSeconds,
    cancelling,
    beginHold,
    beginKeyboardHold,
    endHold,
    endKeyboardHold,
    cancelHold,
    ...pointerHandlers,
  };
}

const startingButtonClass =
  'border-line! bg-[color-mix(in_srgb,var(--color-muted)_10%,var(--color-surface))]! bg-none! text-muted';
const recordingButtonClass =
  'border-danger! bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))]! bg-none! text-danger';
const cancelButtonClass =
  'border-dashed! border-muted! bg-[color-mix(in_srgb,var(--color-muted)_10%,var(--color-surface))]! bg-none! text-muted';

type HoldButtonPhase = 'idle' | 'starting' | 'recording' | 'cancel';

type HoldButtonVisual = {
  className: string;
  busy: boolean;
  content: ReactNode;
};

function holdButtonPhase(
  starting: boolean,
  recording: boolean,
  cancelling: boolean,
): HoldButtonPhase {
  if ((starting || recording) && cancelling) {
    return 'cancel';
  }
  if (starting) {
    return 'starting';
  }
  if (recording) {
    return 'recording';
  }
  return 'idle';
}

function holdButtonVisual(phase: HoldButtonPhase, elapsedSeconds: number): HoldButtonVisual {
  if (phase === 'cancel') {
    return {
      className: cancelButtonClass,
      busy: false,
      content: (
        <>
          <Icon name="x" />
          <span>Release to cancel</span>
        </>
      ),
    };
  }
  if (phase === 'starting') {
    return {
      className: startingButtonClass,
      busy: true,
      content: (
        <>
          <Icon name="loader-circle" spin />
          <span>Starting…</span>
        </>
      ),
    };
  }
  if (phase === 'recording') {
    return {
      className: recordingButtonClass,
      busy: false,
      content: (
        <>
          <span className="record-dot" aria-hidden="true" />
          <Icon name="mic" />
          <span>Recording… {formatElapsed(elapsedSeconds)}</span>
        </>
      ),
    };
  }
  return {
    className: '',
    busy: false,
    content: (
      <>
        <Icon name="mic" />
        <span>Hold to speak</span>
      </>
    ),
  };
}

type HoldRecorder = ReturnType<typeof useHoldRecorder>;

type SpeakHoldButtonProps = {
  buttonRef: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  starting: boolean;
  recording: boolean;
  hold: HoldRecorder;
};

function SpeakHoldButton({ buttonRef, disabled, starting, recording, hold }: SpeakHoldButtonProps) {
  const phase = holdButtonPhase(starting, recording, hold.cancelling);
  const visual = holdButtonVisual(phase, hold.elapsedSeconds);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!disabled && isPlainKey(event, 'Enter') && !hasOpenOverlay()) {
      event.preventDefault();
      if (!event.repeat) {
        hold.beginKeyboardHold('Enter');
      }
    }
  };

  const onKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' && hold.endKeyboardHold('Enter')) {
      event.preventDefault();
    }
  };

  return (
    <Button
      ref={buttonRef}
      disabled={disabled}
      aria-busy={visual.busy || undefined}
      className={`min-h-[52px] w-full touch-none text-sm select-none ${visual.className}`}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        const hadCoords = event.clientX !== 0 || event.clientY !== 0;
        if (
          event.button === 0 &&
          !disabled &&
          hold.beginHold('pointer', event.pointerId, hadCoords)
        ) {
          capturePointer(event.currentTarget, event.pointerId);
        }
      }}
      onPointerMove={hold.movePointerHold}
      onPointerUp={hold.finishPointerHold}
      onPointerCancel={(event) => hold.cancelPointerHold(event.pointerId)}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={() => hold.endHold('keyboard')}
    >
      {visual.content}
    </Button>
  );
}

type SpeakShortcutContext = {
  question: SpeakQuestion;
  shownIndex: number;
  shownExampleId: string | undefined;
  examplesCount: number;
  canOpenSelection: boolean;
  onOpenSelection: () => void;
  speech: Speech;
  hold: HoldRecorder;
  holdButtonRef: RefObject<HTMLButtonElement | null>;
};

function isInsideHoldButton(
  target: EventTarget | null,
  holdButtonRef: RefObject<HTMLButtonElement | null>,
): boolean {
  const button = holdButtonRef.current;
  return button !== null && target instanceof Node && button.contains(target);
}

function handleSpeakSpaceDown(
  event: KeyboardEvent,
  holdButtonRef: RefObject<HTMLButtonElement | null>,
  hold: HoldRecorder,
): boolean {
  if (!isPlainKey(event, ' ')) {
    return false;
  }
  if (
    !isSpeakUnavailableNow() &&
    (!isInteractiveTarget(event.target) || isInsideHoldButton(event.target, holdButtonRef))
  ) {
    event.preventDefault();
    if (!event.repeat) {
      hold.beginKeyboardHold(' ');
    }
  }
  return true;
}

function handleSpeakActionKey(event: KeyboardEvent, ctx: SpeakShortcutContext): void {
  if (event.repeat) {
    return;
  }
  const session = sessionOf('speak').getState();
  const disabled = isSpeakBusy(session) || session.sending;
  if (
    handleExampleNavigationKey(event, {
      mode: 'speak',
      index: ctx.shownIndex,
      count: ctx.examplesCount,
      disabled,
    })
  ) {
    return;
  }
  if (isPlainKey(event, 'e')) {
    if (!disabled && ctx.shownExampleId) {
      event.preventDefault();
      playExampleAudio(ctx.speech, ctx.question.cardId, ctx.shownExampleId);
    }
  } else if (isPlainKey(event, 'w') && !disabled && ctx.canOpenSelection) {
    event.preventDefault();
    ctx.onOpenSelection();
  }
}

function useSpeakShortcuts(ctx: SpeakShortcutContext): void {
  useDocumentKeyDown((event) => {
    if (isPageShortcutIgnored(event, { allowRepeat: true })) {
      return;
    }
    if (!handleSpeakSpaceDown(event, ctx.holdButtonRef, ctx.hold)) {
      handleSpeakActionKey(event, ctx);
    }
  });

  useDocumentKey('keyup', (event) => {
    if (event.key === ' ' && ctx.hold.endKeyboardHold(' ')) {
      event.preventDefault();
    }
  });
}

function useSpeakPromptMicrophone() {
  const mountedRef = useRef(true);

  const warmInBackgroundIfReady = useCallback(() => {
    if (
      !mountedRef.current ||
      !isSpeakMicrophoneSessionActive() ||
      document.visibilityState === 'hidden' ||
      isSpeakUnavailableNow() ||
      isSpeakBusy(sessionOf('speak').getState())
    ) {
      return;
    }
    void warmSpeakMicrophone();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (sessionOf('speak').getState().active) {
        suspendSpeakMicrophoneForPlayback();
      }
    };
  }, []);

  return warmInBackgroundIfReady;
}

export type SpeakPromptProps = {
  question: SpeakQuestion;
  onAutoSubmit: (payload: SpeakSubmitPayload) => void;
};

export function SpeakPrompt({ question, onAutoSubmit }: SpeakPromptProps) {
  const warmInBackgroundIfReady = useSpeakPromptMicrophone();
  const starting = useSession('speak', (session) => session.starting);
  const recording = useSession('speak', (session) => session.recording);
  const sending = useSession('speak', (session) => session.sending);
  const localError = useSession('speak', (session) => session.speakError);
  const locked = useSession('speak', isLocked);

  const busy = starting || recording;
  const controlsDisabled = busy || sending;
  const cancelHoldRef = useRef<() => void>(() => {});
  const prepareForExamplePlay = useCallback((): boolean => {
    const session = sessionOf('speak').getState();
    if (isSpeakBusy(session) || session.sending) {
      return false;
    }
    cancelHoldRef.current();
    suspendSpeakMicrophoneForPlayback();
    cancelReviewAutoAdvance({ stopAudio: false });
    return true;
  }, []);
  const speech = useSpeech({
    onBeforePlay: prepareForExamplePlay,
    onEnded: warmInBackgroundIfReady,
  });
  const hold = useHoldRecorder(locked, speech, onAutoSubmit);
  const holdButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelHoldRef.current = hold.cancelHold;
  }, [hold.cancelHold]);
  const examples = useSpeakExamples({ question, speech, disabled: controlsDisabled });
  useSpeakShortcuts({
    question,
    shownIndex: examples.shownIndex,
    shownExampleId: examples.shownId,
    examplesCount: question.examples.length,
    canOpenSelection: examples.canOpenSelection,
    onOpenSelection: examples.openSelectionFromButton,
    speech,
    hold,
    holdButtonRef,
  });

  return (
    <>
      <p className="text-xl leading-[1.4] font-medium">{question.meaningZh}</p>
      <p className="text-[11px] text-muted">{question.pos}</p>
      {examples.carousel}
      <SpeechFailureRow speech={speech} disabled={controlsDisabled} />
      <div className="mt-[18px] grid gap-2.5">
        <SpeakHoldButton
          buttonRef={holdButtonRef}
          disabled={locked}
          starting={starting}
          recording={recording}
          hold={hold}
        />
        {localError ? (
          <div role="alert" className="flex items-center gap-2 text-xs text-danger">
            <Icon name="circle-alert" />
            <span>{localError}</span>
          </div>
        ) : null}
      </div>
    </>
  );
}
