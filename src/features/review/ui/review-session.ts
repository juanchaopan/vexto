'use client';

// The state of a review while it shows (.docs/design/screens.md, 复习): which question this visit
// asks, the example shown, the answer being written or chosen, Speak capture state, the submit on
// its way and how the answer came out. Each mode has a session of its own. The screen may be kept
// while hidden and shown again, so a session begins each time its screen shows and asks for a new
// question then; pressing Next asks for the next one the same way. Changing the example keeps the
// written answer. Speak recordings are submitted directly on release and only retained in `sent`
// while awaiting Retry after a failed or offline submission.
import { createStore, useStore, type StoreApi } from 'zustand';
import { stopSpeech } from '../../../lib/ui/speech-audio.ts';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import type { ReviewableMode } from '../domain/schedule.ts';
import type { SentSubmission, SubmitResult } from './review-api.ts';
import {
  cancelReviewAutoAdvance,
  usesReviewAudioAutoAdvance,
  usesReviewAutoAdvance,
} from './review-auto-advance.ts';

/** How a submitted answer came out, as the result row shows it. */
export type Outcome =
  | { kind: 'answered'; result: SubmitResult }
  /** Speak server judged the recording as containing no recognizable word. */
  | { kind: 'invalid' }
  /** The question was answered on another device, or its card changed meanwhile. */
  | { kind: 'changed' }
  /** No response: whether the answer was saved is unknown until it is sent again. */
  | { kind: 'offline' };

export type ReviewSession = {
  /** Whether the screen shows; no question is asked while it is hidden. */
  active: boolean;
  /** Counts the questions asked, so each one is fetched afresh. */
  visit: number;
  exampleIndex: number;
  text: string;
  optionId: string | null;
  starting: boolean;
  recording: boolean;
  speakError: string | null;
  sending: boolean;
  /** The last submit sent, which Retry sends again as it is. */
  sent: SentSubmission | null;
  outcome: Outcome | null;
};

const unanswered = {
  exampleIndex: 0,
  text: '',
  optionId: null,
  starting: false,
  recording: false,
  speakError: null,
  sending: false,
  sent: null,
  outcome: null,
} satisfies Partial<ReviewSession>;

function newSession(): StoreApi<ReviewSession> {
  return createStore<ReviewSession>(() => ({ active: false, visit: 0, ...unanswered }));
}

const sessions: Record<ReviewableMode, StoreApi<ReviewSession>> = {
  speak: newSession(),
  spell: newSession(),
  translate: newSession(),
};

export function sessionOf(mode: ReviewableMode): StoreApi<ReviewSession> {
  return sessions[mode];
}

export function useSession<T>(mode: ReviewableMode, select: (session: ReviewSession) => T): T {
  return useStore(sessions[mode], select);
}

/** The screen shows: a new question is asked. */
export function beginReview(mode: ReviewableMode): void {
  if (usesReviewAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: false });
  }
  sessions[mode].setState((session) => ({
    active: true,
    visit: session.visit + 1,
    ...unanswered,
  }));
}

/** The screen is hidden or gone. */
export function leaveReview(mode: ReviewableMode): void {
  if (usesReviewAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: false });
  }
  if (usesReviewAudioAutoAdvance(mode)) {
    stopSpeech();
  }
  sessions[mode].setState({ active: false, ...unanswered });
}

/** Asks for the next question. */
export function askNext(mode: ReviewableMode): void {
  if (usesReviewAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: false });
  }
  if (usesReviewAudioAutoAdvance(mode)) {
    stopSpeech();
  }
  sessions[mode].setState((session) => ({ visit: session.visit + 1, ...unanswered }));
}

export function showExample(mode: ReviewableMode, index: number): void {
  if (usesReviewAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: usesReviewAudioAutoAdvance(mode) });
  }
  sessions[mode].setState({ exampleIndex: index });
}

export function writeAnswer(mode: ReviewableMode, text: string): void {
  sessions[mode].setState({ text });
}

/** Marks Speak starting and clears any prior toast, error, failed submit, or invalid banner when the person presses Hold. */
export function prepareSpeakRecording(): void {
  dismissToast();
  const { outcome } = sessions.speak.getState();
  sessions.speak.setState({
    starting: true,
    recording: false,
    speakError: null,
    sent: null,
    ...(outcome?.kind === 'invalid' ? { outcome: null } : {}),
  });
}

/** Marks Speak recording active once audio capture starts. */
export function enterSpeakRecording(): void {
  sessions.speak.setState({ starting: false, recording: true, speakError: null });
}

/** Ends Speak starting or recording with an inline error. */
export function failSpeakRecording(message: string): void {
  sessions.speak.setState({ starting: false, recording: false, speakError: message });
}

/** Ends Speak starting or recording and clears any inline error. */
export function stopSpeakRecording(): void {
  sessions.speak.setState({ starting: false, recording: false, speakError: null });
}

/** Whether Speak is actively starting capture or recording audio. */
export function isSpeakBusy(session: Pick<ReviewSession, 'starting' | 'recording'>): boolean {
  return session.starting || session.recording;
}

/** Whether the answer can no longer be changed: on its way, or its final/offline outcome is set. */
export function isLocked(session: Pick<ReviewSession, 'sending' | 'outcome'>): boolean {
  return session.sending || (session.outcome !== null && session.outcome.kind !== 'invalid');
}

/** Puts back the answer a submit sent, so Retry shows what it sends again. */
export function answerOf(submission: SentSubmission): Partial<ReviewSession> {
  if (submission.mode === 'speak') {
    return {};
  }
  return 'text' in submission.answer
    ? { text: submission.answer.text }
    : { optionId: submission.answer.optionId };
}
