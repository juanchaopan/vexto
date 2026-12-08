'use client';

// The state of a review while it shows (.docs/design/screens.md, 复习): which question this visit
// asks, the example shown, the answer being written, chosen or recorded, the submit on its way
// and how the answer came out. Each mode has a session of its own. The screen may be kept while
// hidden and shown again, so a session begins each time its screen shows and asks for a new
// question then; pressing Next asks for the next one the same way. Changing the example keeps the
// answer or recording. Speak clips stay only in memory and have their object URLs revoked when
// replaced or when the question or screen ends.
import { createStore, useStore, type StoreApi } from 'zustand';
import { stopSpeech } from '../../../lib/ui/speech-audio.ts';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import type { ReviewableMode } from '../domain/schedule.ts';
import type { SentSubmission, SubmitResult } from './review-api.ts';
import { cancelReviewAutoAdvance } from './review-auto-advance.ts';
import { revokeClip, type RecordedClip } from './speak-recorder.ts';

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
  recorded: RecordedClip | null;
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
  recorded: null,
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

function usesAutoAdvance(mode: ReviewableMode): boolean {
  return mode === 'speak' || mode === 'spell';
}

/** The screen shows: a new question is asked. */
export function beginReview(mode: ReviewableMode): void {
  if (usesAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: false });
  }
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState((session) => ({
    active: true,
    visit: session.visit + 1,
    ...unanswered,
  }));
}

/** The screen is hidden or gone. */
export function leaveReview(mode: ReviewableMode): void {
  if (usesAutoAdvance(mode)) {
    cancelReviewAutoAdvance();
    stopSpeech();
  }
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState({ active: false, ...unanswered });
}

/** Asks for the next question. */
export function askNext(mode: ReviewableMode): void {
  if (usesAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: false });
    stopSpeech();
  }
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState((session) => ({ visit: session.visit + 1, ...unanswered }));
}

export function showExample(mode: ReviewableMode, index: number): void {
  if (usesAutoAdvance(mode)) {
    cancelReviewAutoAdvance({ stopAudio: true });
  }
  sessions[mode].setState({ exampleIndex: index });
}

export function writeAnswer(mode: ReviewableMode, text: string): void {
  sessions[mode].setState({ text });
}

export function chooseOption(mode: ReviewableMode, optionId: string): void {
  sessions[mode].setState({ optionId });
}

/** Marks Speak starting and clears any prior error or invalid banner when the person presses Hold. */
export function prepareSpeakRecording(): void {
  const { outcome } = sessions.speak.getState();
  sessions.speak.setState({
    starting: true,
    recording: false,
    speakError: null,
    ...(outcome?.kind === 'invalid' ? { outcome: null } : {}),
  });
}

/** Marks Speak recording active once audio capture starts. */
export function enterSpeakRecording(): void {
  sessions.speak.setState({ starting: false, recording: true, speakError: null });
}

/** Stores a new validated Speak recording, revoking any previous clip and clearing prior submit state. */
export function acceptSpeakClip(clip: RecordedClip): void {
  const previous = sessions.speak.getState().recorded;
  if (previous && previous.objectUrl !== clip.objectUrl) {
    revokeClip(previous);
  }
  dismissToast();
  sessions.speak.setState({
    starting: false,
    recording: false,
    recorded: clip,
    sent: null,
    speakError: null,
  });
}

/** Ends Speak starting or recording with an inline error, keeping any prior clip. */
export function failSpeakRecording(message: string): void {
  sessions.speak.setState({ starting: false, recording: false, speakError: message });
}

/** Ends Speak starting or recording and clears any inline error without replacing any prior clip. */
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
