'use client';

// The Speak question (.docs/design/screens.md, Speak, screens 73–80): the Chinese meaning in
// large type, the part of speech, an example audio card with `Play example` and `1 / N` arrows
// (no example text or word lookup), a hold-to-speak button (pointer and Space/Enter) with a live
// pulsing red dot and timer while recording, a recorded clip bar with playback, and an inline
// alert row for microphone or local precheck errors.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  pauseAllAudio,
  releaseAudioFocus,
  takeAudioFocus,
  type AudioHolder,
} from '../../../lib/ui/audio-focus.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { useSpeech, type Speech } from '../../../lib/ui/speech-audio.ts';
import { SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import { showToast } from '../../../lib/ui/toast.tsx';
import { PlayExampleButton } from './play-example-button.tsx';
import type { SpeakQuestion } from './review-api.ts';
import {
  acceptSpeakClip,
  enterSpeakRecording,
  failSpeakRecording,
  isLocked,
  prepareSpeakRecording,
  sessionOf,
  showExample,
  stopSpeakRecording,
  useSession,
} from './review-session.ts';
import {
  MIC_ACCESS_ERROR,
  revokeClip,
  startSpeakRecording,
  type ActiveRecording,
  type RecordedClip,
  type RecordingOutcome,
} from './speak-recorder.ts';

const SWIPE_MIN_PX = 45;
const SWIPE_RATIO = 1.3;
const TIMER_INTERVAL_MS = 100;

function formatElapsed(seconds: number): string {
  return `0:${String(seconds).padStart(2, '0')}`;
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
  onIndexChange: (index: number) => void;
  onBeforePlay: () => void;
};

function ExampleAudioCard({
  speech,
  cardId,
  exampleIds,
  index,
  disabled,
  onIndexChange,
  onBeforePlay,
}: ExampleAudioCardProps) {
  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const exampleId = exampleIds[index];

  const move = (delta: number) => {
    const next = index + delta;
    if (!disabled && next >= 0 && next < exampleIds.length) {
      onIndexChange(next);
      showToast(`Example ${next + 1} of ${exampleIds.length}`);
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
        onBeforePlay={onBeforePlay}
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

function useRecordingPlayback(recorded: RecordedClip | null, locked: boolean) {
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const holderRef = useRef<AudioHolder | null>(null);
  const playSeqRef = useRef(0);
  const playing = playingUrl !== null && playingUrl === recorded?.objectUrl && !locked;

  const stop = useCallback(() => {
    playSeqRef.current += 1;
    pauseElement(audioRef.current, holderRef.current);
    setPlayingUrl(null);
  }, []);

  useEffect(() => {
    const audio = new Audio();
    const holder: AudioHolder = {
      pause() {
        playSeqRef.current += 1;
        audio.pause();
        audio.currentTime = 0;
        setPlayingUrl(null);
      },
    };
    const onEnded = () => {
      playSeqRef.current += 1;
      releaseAudioFocus(holder);
      setPlayingUrl(null);
    };
    audio.addEventListener('ended', onEnded);
    audioRef.current = audio;
    holderRef.current = holder;
    return () => {
      audio.removeEventListener('ended', onEnded);
      pauseElement(audio, holder);
      audioRef.current = null;
      holderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!recorded || locked) {
      playSeqRef.current += 1;
      pauseElement(audioRef.current, holderRef.current);
    }
  }, [recorded, locked]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    const holder = holderRef.current;
    if (!audio || !holder || !recorded || locked) {
      return;
    }
    if (playing) {
      stop();
      return;
    }
    const seq = playSeqRef.current + 1;
    playSeqRef.current = seq;
    takeAudioFocus(holder);
    audio.src = recorded.objectUrl;
    audio.currentTime = 0;
    setPlayingUrl(recorded.objectUrl);
    void audio.play().catch(() => {
      if (playSeqRef.current === seq) {
        releaseAudioFocus(holder);
        setPlayingUrl(null);
      }
    });
  }, [locked, playing, recorded, stop]);

  return { playing, stop, toggle };
}

type HoldSource = 'pointer' | 'keyboard';

type HoldState = {
  source: HoldSource | null;
  releaseRequested: boolean;
  recording: ActiveRecording | null;
  token: number;
  timer: ReturnType<typeof setInterval> | null;
};

function clearHoldTimer(state: HoldState): void {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

function resetHold(state: HoldState): void {
  clearHoldTimer(state);
  state.source = null;
  state.recording = null;
  state.releaseRequested = false;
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
  setElapsedSeconds: (seconds: number) => void,
): void {
  if (isSpeakLockedNow() || state.token !== token) {
    discardUnadoptedClip(outcome);
    return;
  }
  state.token += 1;
  resetHold(state);
  setElapsedSeconds(0);
  if (outcome.ok) {
    acceptSpeakClip(outcome.clip);
  } else {
    failSpeakRecording(outcome.message);
  }
}

function deliverFailure(
  state: HoldState,
  token: number,
  message: string,
  setElapsedSeconds: (seconds: number) => void,
): void {
  if (isSpeakLockedNow() || state.token !== token) {
    return;
  }
  state.token += 1;
  resetHold(state);
  setElapsedSeconds(0);
  failSpeakRecording(message);
}

function finishHold(
  state: HoldState,
  active: ActiveRecording,
  token: number,
  setElapsedSeconds: (seconds: number) => void,
): void {
  resetHold(state);
  void active.stop().then(
    (outcome) => deliverOutcome(state, token, outcome, setElapsedSeconds),
    () => deliverFailure(state, token, MIC_ACCESS_ERROR, setElapsedSeconds),
  );
}

function startActiveHold(
  state: HoldState,
  active: ActiveRecording,
  token: number,
  setElapsedSeconds: (seconds: number) => void,
): void {
  if (isSpeakLockedNow() || state.token !== token) {
    active.cancel();
    return;
  }
  if (state.releaseRequested) {
    finishHold(state, active, token, setElapsedSeconds);
    return;
  }
  state.recording = active;
  const startedAt = Date.now();
  setElapsedSeconds(0);
  enterSpeakRecording();
  state.timer = setInterval(() => {
    setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
  }, TIMER_INTERVAL_MS);
}

function useHoldRecorder(locked: boolean, speech: Speech) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const holdRef = useRef<HoldState>({
    source: null,
    releaseRequested: false,
    recording: null,
    token: 0,
    timer: null,
  });

  const beginHold = useCallback(
    (source: HoldSource) => {
      const state = holdRef.current;
      if (locked || isSpeakLockedNow() || state.source !== null) {
        return;
      }
      const token = state.token + 1;
      state.token = token;
      state.source = source;
      state.releaseRequested = false;
      state.recording = null;
      speech.stop();
      pauseAllAudio();
      prepareSpeakRecording();

      const onAutoStop = (outcome: RecordingOutcome) => {
        deliverOutcome(state, token, outcome, setElapsedSeconds);
      };

      void startSpeakRecording(onAutoStop).then(
        (active) => startActiveHold(state, active, token, setElapsedSeconds),
        (error: unknown) => {
          const message =
            error instanceof Error && error.message ? error.message : MIC_ACCESS_ERROR;
          deliverFailure(state, token, message, setElapsedSeconds);
        },
      );
    },
    [locked, speech],
  );

  const endHold = useCallback((source: HoldSource) => {
    const state = holdRef.current;
    if (state.source !== source) {
      return;
    }
    state.releaseRequested = true;
    if (state.recording) {
      finishHold(state, state.recording, state.token, setElapsedSeconds);
    }
  }, []);

  useEffect(() => {
    if (!locked) {
      return;
    }
    const state = holdRef.current;
    state.token += 1;
    state.recording?.cancel();
    resetHold(state);
    stopSpeakRecording();
  }, [locked]);

  useEffect(() => {
    const state = holdRef.current;
    return () => {
      state.token += 1;
      state.recording?.cancel();
      resetHold(state);
    };
  }, []);

  return { elapsedSeconds, beginHold, endHold };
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

const recordingButtonClass =
  'border-danger! bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))]! bg-none! text-danger';

export function SpeakPrompt({ question }: { question: SpeakQuestion }) {
  const speech = useSpeech();
  const index = useSession('speak', (session) => session.exampleIndex);
  const recording = useSession('speak', (session) => session.recording);
  const recorded = useSession('speak', (session) => session.recorded);
  const localError = useSession('speak', (session) => session.speakError);
  const locked = useSession('speak', isLocked);

  const shownIndex = Math.min(index, Math.max(0, question.exampleIds.length - 1));
  const playback = useRecordingPlayback(recorded, locked);
  const { elapsedSeconds, beginHold, endHold } = useHoldRecorder(locked, speech);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === ' ' || event.key === 'Enter') && !locked) {
      event.preventDefault();
      if (!event.repeat) {
        beginHold('keyboard');
      }
    }
  };

  const onKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      endHold('keyboard');
    }
  };

  return (
    <>
      <p className="text-xl leading-[1.4] font-medium">{question.meaningZh}</p>
      <p className="text-[11px] text-muted">{question.pos}</p>
      <ExampleAudioCard
        speech={speech}
        cardId={question.cardId}
        exampleIds={question.exampleIds}
        index={shownIndex}
        disabled={recording}
        onIndexChange={(next) => showExample('speak', next)}
        onBeforePlay={playback.stop}
      />
      <SpeechFailureRow speech={speech} />
      <div className="mt-[18px] grid gap-2.5">
        <Button
          disabled={locked}
          className={`min-h-[52px] w-full touch-none text-sm select-none ${recording ? recordingButtonClass : ''}`}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => {
            if (event.button === 0 && !locked) {
              capturePointer(event.currentTarget, event.pointerId);
              beginHold('pointer');
            }
          }}
          onPointerUp={() => endHold('pointer')}
          onPointerCancel={() => endHold('pointer')}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onBlur={() => endHold('keyboard')}
        >
          {recording ? (
            <>
              <span className="record-dot" aria-hidden="true" />
              <Icon name="mic" />
              <span>Recording… {formatElapsed(elapsedSeconds)}</span>
            </>
          ) : (
            <>
              <Icon name="mic" />
              <span>{recorded ? 'Hold to re-record' : 'Hold to speak'}</span>
            </>
          )}
        </Button>
        {!recording && recorded ? (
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
