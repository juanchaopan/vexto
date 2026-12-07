'use client';

// The Speak question (.docs/design/screens.md, Speak, screens 73–80 and 91–92): the Chinese
// meaning in large type, the part of speech, an example audio card with `Play example` and `1 / N`
// arrows (no example text or word lookup), a hold-to-speak button (pointer and Space/Enter) with
// neutral-gray `Starting…` feedback during capture startup, live pulsing red dot and timer while
// recording, pointer drag-out-to-cancel beyond a 12px tolerance, a recorded clip bar with playback,
// playback-first microphone suspension with silent post-playback warm-up, and an inline alert row
// for microphone or local precheck errors.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  pauseAllAudio,
  releaseAudioFocus,
  takeAudioFocus,
  type AudioHolder,
} from '../../../lib/ui/audio-focus.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasModifier,
  hasOpenOverlay,
  isInteractiveTarget,
  isPlainKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { onSignOut } from '../../../lib/ui/sign-out-cleanup.ts';
import { useSpeech, type Speech } from '../../../lib/ui/speech-audio.ts';
import { SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import { PlayExampleButton } from './play-example-button.tsx';
import type { SpeakQuestion } from './review-api.ts';
import {
  acceptSpeakClip,
  enterSpeakRecording,
  failSpeakRecording,
  isLocked,
  isSpeakBusy,
  prepareSpeakRecording,
  sessionOf,
  stopSpeakRecording,
  useSession,
} from './review-session.ts';
import {
  handleExampleNavigationKey,
  playExampleAudio,
  stepReviewExample,
} from './review-shortcuts.ts';
import {
  isSpeakMicrophoneSessionActive,
  MIC_ACCESS_ERROR,
  revokeClip,
  startSpeakRecording,
  suspendSpeakMicrophoneForPlayback,
  TOO_SHORT_ERROR,
  warmSpeakMicrophone,
  type ActiveRecording,
  type RecordedClip,
  type RecordingOutcome,
} from './speak-recorder.ts';

const SWIPE_MIN_PX = 45;
const SWIPE_RATIO = 1.3;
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

type ExampleAudioCardProps = {
  speech: Speech;
  cardId: string;
  exampleIds: readonly string[];
  index: number;
  disabled: boolean;
};

function ExampleAudioCard({ speech, cardId, exampleIds, index, disabled }: ExampleAudioCardProps) {
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const exampleId = exampleIds[index];

  const move = (delta: -1 | 1) => {
    if (!disabled) {
      stepReviewExample('speak', index, exampleIds.length, delta);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!disabled) {
      swipeStart.current = { x: event.clientX, y: event.clientY };
    }
  };

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    if (!start || disabled) {
      return;
    }
    const across = event.clientX - start.x;
    const down = Math.abs(event.clientY - start.y);
    if (Math.abs(across) >= SWIPE_MIN_PX && Math.abs(across) > SWIPE_RATIO * down) {
      move(across < 0 ? 1 : -1);
    }
  };

  return (
    <section
      role="group"
      aria-label="Example audio"
      className="mt-3.5 touch-pan-y rounded-[5px] border border-line bg-surface p-3"
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      <PlayExampleButton
        speech={speech}
        cardId={cardId}
        exampleId={exampleId}
        disabled={disabled}
      />
      <div className="mt-3 grid grid-cols-[44px_minmax(0,1fr)_44px] items-center">
        <Button
          variant="flat"
          shape="icon"
          aria-label="Previous example"
          disabled={disabled || index === 0}
          onClick={() => move(-1)}
        >
          <Icon name="chevron-left" />
        </Button>
        <span
          role="status"
          aria-live="polite"
          className="text-center text-[11px] whitespace-nowrap text-muted tabular-nums"
        >
          {index + 1} / {exampleIds.length}
        </span>
        <Button
          variant="flat"
          shape="icon"
          aria-label="Next example"
          disabled={disabled || index === exampleIds.length - 1}
          onClick={() => move(1)}
        >
          <Icon name="chevron-right" />
        </Button>
      </div>
    </section>
  );
}

function pauseElement(audio: HTMLAudioElement | null, holder: AudioHolder | null): void {
  if (audio) {
    audio.pause();
    audio.currentTime = 0;
  }
  if (holder) {
    releaseAudioFocus(holder);
  }
}

type RecordingPlaybackOptions = {
  onBeforePlay: () => boolean | void;
  onPlaybackFinished: () => void;
};

function attachRecordingAudio(handlers: {
  onPause: () => void;
  onEnded: (holder: AudioHolder) => void;
}) {
  const audio = new Audio();
  const holder: AudioHolder = {
    pause() {
      audio.pause();
      audio.currentTime = 0;
      handlers.onPause();
    },
  };
  const onEnded = () => handlers.onEnded(holder);
  audio.addEventListener('ended', onEnded);
  return {
    audio,
    holder,
    dispose() {
      audio.removeEventListener('ended', onEnded);
      pauseElement(audio, holder);
    },
  };
}

function useSignOutAndPageHide(onStop: () => void): void {
  useEffect(() => {
    const offSignOut = onSignOut(onStop);
    window.addEventListener('pagehide', onStop);
    return () => {
      offSignOut();
      window.removeEventListener('pagehide', onStop);
    };
  }, [onStop]);
}

function useRecordingPlayback(
  recorded: RecordedClip | null,
  locked: boolean,
  { onBeforePlay, onPlaybackFinished }: RecordingPlaybackOptions,
) {
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const holderRef = useRef<AudioHolder | null>(null);
  const playSeqRef = useRef(0);
  const activeRef = useRef(false);
  const onPlaybackFinishedRef = useRef(onPlaybackFinished);
  const playing = playingUrl !== null && playingUrl === recorded?.objectUrl && !locked;

  useEffect(() => {
    onPlaybackFinishedRef.current = onPlaybackFinished;
  }, [onPlaybackFinished]);

  const stop = useCallback(() => {
    playSeqRef.current += 1;
    activeRef.current = false;
    pauseElement(audioRef.current, holderRef.current);
    setPlayingUrl(null);
  }, []);

  useEffect(() => {
    const attached = attachRecordingAudio({
      onPause() {
        playSeqRef.current += 1;
        activeRef.current = false;
        setPlayingUrl(null);
      },
      onEnded(holder) {
        if (!activeRef.current) {
          return;
        }
        playSeqRef.current += 1;
        activeRef.current = false;
        releaseAudioFocus(holder);
        setPlayingUrl(null);
        onPlaybackFinishedRef.current();
      },
    });
    audioRef.current = attached.audio;
    holderRef.current = attached.holder;
    return () => {
      activeRef.current = false;
      attached.dispose();
      audioRef.current = null;
      holderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!recorded || locked) {
      playSeqRef.current += 1;
      activeRef.current = false;
      pauseElement(audioRef.current, holderRef.current);
    }
  }, [recorded, locked]);

  useSignOutAndPageHide(stop);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    const holder = holderRef.current;
    if (!audio || !holder || !recorded || locked) {
      return;
    }
    if (playing) {
      stop();
      onPlaybackFinishedRef.current();
      return;
    }
    if (onBeforePlay() === false) {
      return;
    }
    const seq = playSeqRef.current + 1;
    playSeqRef.current = seq;
    activeRef.current = true;
    takeAudioFocus(holder);
    audio.src = recorded.objectUrl;
    audio.currentTime = 0;
    setPlayingUrl(recorded.objectUrl);
    void audio.play().catch(() => {
      if (playSeqRef.current === seq) {
        activeRef.current = false;
        releaseAudioFocus(holder);
        setPlayingUrl(null);
      }
    });
  }, [locked, onBeforePlay, playing, recorded, stop]);

  return { playing, stop, toggle };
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

function isSpeakLockedNow(): boolean {
  return isLocked(sessionOf('speak').getState());
}

function discardUnadoptedClip(outcome: RecordingOutcome): void {
  if (!outcome.ok) {
    return;
  }
  const activeUrl = sessionOf('speak').getState().recorded?.objectUrl;
  if (activeUrl !== outcome.clip.objectUrl) {
    revokeClip(outcome.clip);
  }
}

function deliverOutcome(
  state: HoldState,
  token: number,
  outcome: RecordingOutcome,
  callbacks: HoldCallbacks,
): void {
  if (isSpeakLockedNow() || state.token !== token) {
    discardUnadoptedClip(outcome);
    return;
  }
  state.token += 1;
  resetHold(state);
  callbacks.setElapsedSeconds(0);
  callbacks.setCancelling(false);
  if (outcome.ok) {
    acceptSpeakClip(outcome.clip);
  } else {
    failSpeakRecording(outcome.message);
  }
}

function finishHold(
  state: HoldState,
  active: ActiveRecording,
  token: number,
  callbacks: HoldCallbacks,
  releasedBeforeStart: boolean,
): void {
  resetHold(state);
  state.finishing = true;
  void active.stop().then(
    (outcome) => {
      if (releasedBeforeStart && outcome.ok) {
        discardUnadoptedClip(outcome);
        deliverOutcome(state, token, { ok: false, message: TOO_SHORT_ERROR }, callbacks);
        return;
      }
      deliverOutcome(state, token, outcome, callbacks);
    },
    () =>
      deliverOutcome(
        state,
        token,
        { ok: false, message: releasedBeforeStart ? TOO_SHORT_ERROR : MIC_ACCESS_ERROR },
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
  if (isSpeakLockedNow() || state.token !== token) {
    active.cancel();
    return;
  }
  state.abort = null;
  if (state.releaseRequested) {
    finishHold(state, active, token, callbacks, true);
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
      discardUnadoptedClip(outcome);
      cancelHold();
      return;
    }
    deliverOutcome(state, token, outcome, callbacks);
  };

  void startSpeakRecording(onAutoStop, abort.signal).then(
    (active) => startActiveHold(state, active, token, callbacks),
    (error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : MIC_ACCESS_ERROR;
      deliverOutcome(state, token, { ok: false, message }, callbacks);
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
    finishHold(state, state.recording, state.token, callbacks, false);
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
): void {
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        cancelHold();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', cancelHold);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', cancelHold);
    };
  }, [cancelHold]);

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

function useHoldRecorder(locked: boolean, speech: Speech) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const holdRef = useRef<HoldState>(createHoldState());

  const cancelHold = useCallback(() => {
    cancelHoldState(holdRef.current, { setElapsedSeconds, setCancelling });
  }, []);

  const beginHold = useCallback(
    (
      source: HoldSource,
      pointerId: number | null,
      pointerDownHadCoords = false,
      keyboardKey: SpeakKeyboardKey | null = null,
    ): boolean => {
      const state = holdRef.current;
      if (locked || isSpeakLockedNow() || state.source !== null) {
        return false;
      }
      beginHoldState(
        state,
        source,
        pointerId,
        pointerDownHadCoords,
        keyboardKey,
        speech,
        { setElapsedSeconds, setCancelling },
        cancelHold,
      );
      return true;
    },
    [cancelHold, locked, speech],
  );

  const beginKeyboardHold = useCallback(
    (key: SpeakKeyboardKey): boolean => beginHold('keyboard', null, false, key),
    [beginHold],
  );

  const endHold = useCallback((source: HoldSource) => {
    endHoldState(holdRef.current, source, { setElapsedSeconds, setCancelling });
  }, []);

  const endKeyboardHold = useCallback(
    (key: SpeakKeyboardKey): boolean =>
      endKeyboardHoldState(holdRef.current, key, { setElapsedSeconds, setCancelling }),
    [],
  );

  const movePointerHold = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    movePointerHoldState(holdRef.current, event, setCancelling);
  }, []);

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
    [cancelHold, endHold],
  );

  const cancelPointerHold = useCallback(
    (pointerId: number) => {
      const state = holdRef.current;
      if (state.source === 'pointer' && state.pointerId === pointerId) {
        cancelHold();
      }
    },
    [cancelHold],
  );

  useHoldLifecycle(holdRef, locked, cancelHold);

  return {
    elapsedSeconds,
    cancelling,
    beginHold,
    beginKeyboardHold,
    endHold,
    endKeyboardHold,
    cancelHold,
    movePointerHold,
    finishPointerHold,
    cancelPointerHold,
  };
}

type RecordedBarProps = {
  clip: RecordedClip;
  playing: boolean;
  disabled: boolean;
  onToggle: () => void;
};

function RecordedBar({ clip, playing, disabled, onToggle }: RecordedBarProps) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-2 rounded border border-line bg-surface px-3 py-1.5">
      <span className="text-xs text-muted">Recorded · {clip.durationSeconds.toFixed(1)}s</span>
      <Button
        variant="flat"
        className="text-xs"
        disabled={disabled}
        aria-label={playing ? 'Stop recording' : 'Play your recording'}
        onClick={onToggle}
      >
        <Icon name={playing ? 'square' : 'play'} />
        {playing ? 'Stop recording' : 'Play recording'}
      </Button>
    </div>
  );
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

function holdButtonVisual(
  phase: HoldButtonPhase,
  elapsedSeconds: number,
  hasRecorded: boolean,
): HoldButtonVisual {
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
        <span>{hasRecorded ? 'Hold to re-record' : 'Hold to speak'}</span>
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
  hasRecorded: boolean;
  hold: HoldRecorder;
};

function SpeakHoldButton({
  buttonRef,
  disabled,
  starting,
  recording,
  hasRecorded,
  hold,
}: SpeakHoldButtonProps) {
  const phase = holdButtonPhase(starting, recording, hold.cancelling);
  const visual = holdButtonVisual(phase, hold.elapsedSeconds, hasRecorded);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (
      !disabled &&
      !event.defaultPrevented &&
      !hasModifier(event) &&
      !event.shiftKey &&
      !hasOpenOverlay() &&
      event.key === 'Enter'
    ) {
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
  speech: Speech;
  hold: HoldRecorder;
  holdButtonRef: RefObject<HTMLButtonElement | null>;
  togglePlayback: () => void;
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
    !isSpeakLockedNow() &&
    (!isInteractiveTarget(event.target) || isInsideHoldButton(event.target, holdButtonRef))
  ) {
    event.preventDefault();
    if (!event.repeat) {
      hold.beginKeyboardHold(' ');
    }
  }
  return true;
}

function handleSpeakPlaybackKey(
  event: KeyboardEvent,
  ctx: SpeakShortcutContext,
  busy: boolean,
): void {
  const session = sessionOf('speak').getState();
  if (isPlainKey(event, 'e')) {
    const exampleId = ctx.question.exampleIds[ctx.shownIndex];
    if (!busy && !session.sending && exampleId) {
      event.preventDefault();
      playExampleAudio(ctx.speech, ctx.question.cardId, exampleId);
    }
    return;
  }
  if (isPlainKey(event, 'p') && !busy && !isLocked(session) && session.recorded !== null) {
    event.preventDefault();
    ctx.togglePlayback();
  }
}

function handleSpeakActionKey(event: KeyboardEvent, ctx: SpeakShortcutContext): void {
  if (event.repeat) {
    return;
  }
  const busy = isSpeakBusy(sessionOf('speak').getState());
  if (
    handleExampleNavigationKey(event, {
      mode: 'speak',
      index: ctx.shownIndex,
      count: ctx.question.exampleIds.length,
      disabled: busy,
    })
  ) {
    return;
  }
  handleSpeakPlaybackKey(event, ctx, busy);
}

function useSpeakShortcuts({
  question,
  shownIndex,
  speech,
  hold,
  holdButtonRef,
  togglePlayback,
}: SpeakShortcutContext): void {
  useEffect(() => {
    const current: SpeakShortcutContext = {
      question,
      shownIndex,
      speech,
      hold,
      holdButtonRef,
      togglePlayback,
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        hasModifier(event) ||
        hasOpenOverlay() ||
        isTextEditableTarget(event.target)
      ) {
        return;
      }
      if (!handleSpeakSpaceDown(event, holdButtonRef, hold)) {
        handleSpeakActionKey(event, current);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ' && hold.endKeyboardHold(' ')) {
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
    };
  }, [hold, holdButtonRef, question, shownIndex, speech, togglePlayback]);
}

function useSpeakPromptMicrophone() {
  const mountedRef = useRef(true);
  const outcome = useSession('speak', (session) => session.outcome);

  const warmInBackgroundIfReady = useCallback(() => {
    if (
      !mountedRef.current ||
      !isSpeakMicrophoneSessionActive() ||
      document.visibilityState === 'hidden' ||
      isSpeakLockedNow() ||
      isSpeakBusy(sessionOf('speak').getState())
    ) {
      return;
    }
    void warmSpeakMicrophone();
  }, []);

  useEffect(() => {
    if (outcome !== null && outcome.kind !== 'invalid') {
      suspendSpeakMicrophoneForPlayback();
    }
  }, [outcome]);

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

export function SpeakPrompt({ question }: { question: SpeakQuestion }) {
  const warmInBackgroundIfReady = useSpeakPromptMicrophone();
  const index = useSession('speak', (session) => session.exampleIndex);
  const starting = useSession('speak', (session) => session.starting);
  const recording = useSession('speak', (session) => session.recording);
  const recorded = useSession('speak', (session) => session.recorded);
  const localError = useSession('speak', (session) => session.speakError);
  const locked = useSession('speak', isLocked);

  const busy = starting || recording;
  const shownIndex = Math.min(index, Math.max(0, question.exampleIds.length - 1));
  const cancelHoldRef = useRef<() => void>(() => {});
  const prepareForPlayback = useCallback((): boolean => {
    if (isSpeakBusy(sessionOf('speak').getState())) {
      return false;
    }
    cancelHoldRef.current();
    suspendSpeakMicrophoneForPlayback();
    return true;
  }, []);
  const playback = useRecordingPlayback(recorded, locked, {
    onBeforePlay: prepareForPlayback,
    onPlaybackFinished: warmInBackgroundIfReady,
  });
  const { stop: stopRecordingPlayback } = playback;
  const prepareForExamplePlay = useCallback((): boolean => {
    if (!prepareForPlayback()) {
      return false;
    }
    stopRecordingPlayback();
    return true;
  }, [prepareForPlayback, stopRecordingPlayback]);
  const speech = useSpeech({
    onBeforePlay: prepareForExamplePlay,
    onEnded: warmInBackgroundIfReady,
  });
  const { stop: stopSpeechPlayback } = speech;
  useEffect(() => {
    window.addEventListener('pagehide', stopSpeechPlayback);
    return () => window.removeEventListener('pagehide', stopSpeechPlayback);
  }, [stopSpeechPlayback]);
  const hold = useHoldRecorder(locked, speech);
  const holdButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelHoldRef.current = hold.cancelHold;
  }, [hold.cancelHold]);
  useSpeakShortcuts({
    question,
    shownIndex,
    speech,
    hold,
    holdButtonRef,
    togglePlayback: playback.toggle,
  });

  return (
    <>
      <p className="text-xl leading-[1.4] font-medium">{question.meaningZh}</p>
      <p className="text-[11px] text-muted">{question.pos}</p>
      <ExampleAudioCard
        speech={speech}
        cardId={question.cardId}
        exampleIds={question.exampleIds}
        index={shownIndex}
        disabled={busy}
      />
      <SpeechFailureRow speech={speech} disabled={busy} />
      <div className="mt-[18px] grid gap-2.5">
        <SpeakHoldButton
          buttonRef={holdButtonRef}
          disabled={locked}
          starting={starting}
          recording={recording}
          hasRecorded={recorded !== null}
          hold={hold}
        />
        {!busy && recorded ? (
          <RecordedBar
            clip={recorded}
            playing={playback.playing}
            disabled={locked}
            onToggle={playback.toggle}
          />
        ) : null}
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
