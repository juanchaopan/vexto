'use client';

// Post-judgment auto-advance for review modes (.docs/design/rules.md, Speak, Spell, and Translate;
// .docs/design/screens.md, Speak, Spell, and Translate). After a card is judged `correct` or
// `incorrect`:
//   - Speak and Spell silently play `card-word` on slot 0 while concurrently preloading the
//     currently selected `card-example` on slot 1 from the client URL cache when present (never
//     issuing `/api/media/playback` early), wait 300 ms, play `card-example` (reusing the
//     preloaded slot without reassigning `src`, or falling back to `/api/media/playback`), wait
//     300 ms, and advance to the next card. Non-access audio failures degrade silently without UI
//     errors (skipping a failed word straight to the example, waiting 300 ms if the word played
//     and the example failed, or waiting 1500 ms if neither played); access errors cancel
//     auto-advance so the query client's session/access handling takes over.
//   - Translate advances after a short timer without playing any audio (800 ms after `correct`,
//     1500 ms after `incorrect`).
// Manual Next/Enter, Play example, example switching, lookup/word selection, leaving review,
// pagehide, sign-out, and external audio focus interruptions cancel any active run immediately.
import type { QueryClient } from '@tanstack/react-query';
import { onSignOut } from '../../../lib/ui/sign-out-cleanup.ts';
import {
  clearPreloadedSpeech,
  onSpeechAudioInterrupted,
  playSpeechSilently,
  stopSpeech,
  type SilentSpeechOptions,
  type SpeechLocator,
} from '../../../lib/ui/speech-audio.ts';
import type { ReviewableMode } from '../domain/schedule.ts';

/** Whether a review mode runs post-judgment audio auto-playback before auto-advancing. */
export function usesReviewAudioAutoAdvance(mode: ReviewableMode): mode is 'speak' | 'spell' {
  return mode === 'speak' || mode === 'spell';
}

/** Delay between post-judgment word/example playback steps and before auto-advancing. */
export const REVIEW_AUTO_STEP_DELAY_MS = 300;

/** Fallback delay before auto-advancing when both word and example playback fail silently. */
export const REVIEW_AUTO_FALLBACK_DELAY_MS = 1500;

/** Delay before Translate auto-advances after a correct answer. */
export const TRANSLATE_AUTO_ADVANCE_CORRECT_MS = 800;

/** Delay before Translate auto-advances after an incorrect answer or empty submit. */
export const TRANSLATE_AUTO_ADVANCE_INCORRECT_MS = 1500;

export type ReviewAutoAdvanceOptions = {
  queryClient: QueryClient;
  cardId: string;
  exampleId: string | null;
  isCurrent: () => boolean;
  onAdvance: () => void;
};

export type TranslateAutoAdvanceOptions = {
  delayMs: number;
  isCurrent: () => boolean;
  onAdvance: () => void;
};

let activeToken = 0;
let active = false;
let activeHasAudio = false;
let cancelPendingWait: (() => void) | null = null;

function finishRun(token: number): void {
  if (activeToken === token) {
    active = false;
    activeHasAudio = false;
  }
}

function waitForDelay(ms: number, token: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (!active || activeToken !== token) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      if (cancelPendingWait === cancel) {
        cancelPendingWait = null;
      }
      resolve(active && activeToken === token);
    }, ms);
    const cancel = () => {
      clearTimeout(timer);
      if (cancelPendingWait === cancel) {
        cancelPendingWait = null;
      }
      resolve(false);
    };
    cancelPendingWait = cancel;
  });
}

type StepStatus = 'ended' | 'failed' | 'stop';

async function playStep(
  queryClient: QueryClient,
  locator: SpeechLocator,
  isRunCurrent: () => boolean,
  options?: SilentSpeechOptions,
): Promise<StepStatus> {
  const outcome = await playSpeechSilently(queryClient, locator, options);
  if (!isRunCurrent() || outcome === 'cancelled' || outcome === 'access-error') {
    return 'stop';
  }
  return outcome;
}

async function playExampleStep(
  token: number,
  queryClient: QueryClient,
  exampleLocator: SpeechLocator | undefined,
  wordPlayed: boolean,
  isRunCurrent: () => boolean,
): Promise<StepStatus> {
  if (!exampleLocator) {
    return 'failed';
  }
  if (wordPlayed && !(await waitForDelay(REVIEW_AUTO_STEP_DELAY_MS, token))) {
    return 'stop';
  }
  if (!isRunCurrent()) {
    return 'stop';
  }
  return playStep(queryClient, exampleLocator, isRunCurrent);
}

function exampleLocatorOf(
  options: Pick<ReviewAutoAdvanceOptions, 'cardId' | 'exampleId'>,
): SpeechLocator | undefined {
  return options.exampleId !== null
    ? { kind: 'card-example', cardId: options.cardId, exampleId: options.exampleId }
    : undefined;
}

function advanceDelayMs(wordStatus: StepStatus, exampleStatus: StepStatus): number {
  const anyPlayed = wordStatus === 'ended' || exampleStatus === 'ended';
  return anyPlayed ? REVIEW_AUTO_STEP_DELAY_MS : REVIEW_AUTO_FALLBACK_DELAY_MS;
}

async function runReviewAutoAdvance(
  token: number,
  options: ReviewAutoAdvanceOptions,
): Promise<void> {
  const isRunCurrent = () => active && activeToken === token && options.isCurrent();
  let shouldAdvance = false;
  try {
    if (!isRunCurrent()) {
      return;
    }

    const exampleLocator = exampleLocatorOf(options);
    const wordStatus = await playStep(
      options.queryClient,
      { kind: 'card-word', cardId: options.cardId },
      isRunCurrent,
      exampleLocator ? { preloadNext: exampleLocator } : undefined,
    );
    if (wordStatus === 'stop') {
      return;
    }

    const exampleStatus = await playExampleStep(
      token,
      options.queryClient,
      exampleLocator,
      wordStatus === 'ended',
      isRunCurrent,
    );
    if (exampleStatus === 'stop') {
      return;
    }

    const waited = await waitForDelay(advanceDelayMs(wordStatus, exampleStatus), token);
    shouldAdvance = waited && options.isCurrent();
  } finally {
    if (activeToken === token) {
      clearPreloadedSpeech();
    }
    finishRun(token);
  }
  if (shouldAdvance) {
    options.onAdvance();
  }
}

async function runTranslateAutoAdvance(
  token: number,
  options: TranslateAutoAdvanceOptions,
): Promise<void> {
  let shouldAdvance = false;
  try {
    if (!active || activeToken !== token || !options.isCurrent()) {
      return;
    }
    const waited = await waitForDelay(options.delayMs, token);
    shouldAdvance = waited && options.isCurrent();
  } finally {
    finishRun(token);
  }
  if (shouldAdvance) {
    options.onAdvance();
  }
}

/**
 * Reserves an epoch for a pending post-judgment auto-advance run before a submit request resolves.
 * Any subsequent cancellation or new run advances the epoch and invalidates this reservation.
 */
export function reserveReviewAutoAdvance(): number {
  cancelReviewAutoAdvance({ stopAudio: false });
  return activeToken;
}

/** Whether a reservation from `reserveReviewAutoAdvance()` has not been invalidated. */
export function isReviewAutoAdvanceReserved(epoch: number): boolean {
  return !active && activeToken === epoch;
}

/** Starts a post-judgment review auto-playback and auto-advance sequence, replacing any prior run. */
export function startReviewAutoAdvance(options: ReviewAutoAdvanceOptions): void {
  cancelReviewAutoAdvance({ stopAudio: false });
  const token = activeToken;
  active = true;
  activeHasAudio = true;
  void runReviewAutoAdvance(token, options);
}

/** Starts a post-judgment timed auto-advance for Translate without playing audio, replacing any prior run. */
export function startTranslateAutoAdvance(options: TranslateAutoAdvanceOptions): void {
  cancelReviewAutoAdvance({ stopAudio: false });
  const token = activeToken;
  active = true;
  activeHasAudio = false;
  void runTranslateAutoAdvance(token, options);
}

/**
 * Cancels any active review auto-advance sequence and pending timer. When `stopAudio` is true,
 * speech playback is only stopped if an audio-backed auto-advance run was actually active so
 * unrelated manual playback and silent Translate timers leave speech audio undisturbed.
 */
export function cancelReviewAutoAdvance(options?: { stopAudio?: boolean }): void {
  const wasActive = active;
  const hadAudio = activeHasAudio;
  activeToken += 1;
  active = false;
  activeHasAudio = false;
  const cancelWait = cancelPendingWait;
  cancelPendingWait = null;
  cancelWait?.();
  if (wasActive && hadAudio) {
    if (options?.stopAudio) {
      stopSpeech();
    } else {
      clearPreloadedSpeech();
    }
  }
}

onSpeechAudioInterrupted(() => {
  if (active && activeHasAudio) {
    cancelReviewAutoAdvance({ stopAudio: false });
  }
});

onSignOut(() => {
  cancelReviewAutoAdvance({ stopAudio: true });
});
