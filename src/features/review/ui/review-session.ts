'use client';

// The state of a review while it shows (.docs/design/screens.md, 复习): which question this visit
// asks, the example shown, the answer being written, chosen or recorded, the submit on its way
// and how the answer came out. Each mode has a session of its own. The screen may be kept while
// hidden and shown again, so a session begins each time its screen shows and asks for a new
// question then; pressing Next asks for the next one the same way. Changing the example keeps the
// answer or recording. Speak clips stay only in memory and have their object URLs revoked when
// replaced or when the question or screen ends.
import { createStore, useStore, type StoreApi } from 'zustand';
import type { ReviewableMode } from '../domain/schedule.ts';
import type { SentSubmission, SubmitResult } from './review-api.ts';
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
  recording: boolean;
  recordElapsed: number;
  recorded: RecordedClip | null;
  localError: string | null;
  pendingOperationId: string | null;
  sending: boolean;
  /** The last submit sent, which Retry sends again as it is. */
  sent: SentSubmission | null;
  outcome: Outcome | null;
};

const unanswered = {
  exampleIndex: 0,
  text: '',
  optionId: null,
  recording: false,
  recordElapsed: 0,
  recorded: null,
  localError: null,
  pendingOperationId: null,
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
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState((session) => ({
    active: true,
    visit: session.visit + 1,
    ...unanswered,
  }));
}

/** The screen is hidden or gone. */
export function leaveReview(mode: ReviewableMode): void {
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState({
    active: false,
    recording: false,
    recordElapsed: 0,
    recorded: null,
    localError: null,
    pendingOperationId: null,
  });
}

/** Asks for the next question. */
export function askNext(mode: ReviewableMode): void {
  revokeClip(sessions[mode].getState().recorded);
  sessions[mode].setState((session) => ({ visit: session.visit + 1, ...unanswered }));
}

export function showExample(mode: ReviewableMode, index: number): void {
  sessions[mode].setState({ exampleIndex: index });
}

export function writeAnswer(mode: ReviewableMode, text: string): void {
  sessions[mode].setState({ text });
}

export function chooseOption(mode: ReviewableMode, optionId: string): void {
  sessions[mode].setState({ optionId });
}

/** Prepares a Speak session when the person presses Hold to record or re-record. */
export function prepareSpeakRecording(): void {
  sessions.speak.setState((session) => ({
    localError: null,
    outcome: session.outcome?.kind === 'invalid' ? null : session.outcome,
  }));
}

/** Marks Speak recording active at elapsed time 0. */
export function enterSpeakRecording(): void {
  sessions.speak.setState({ recording: true, recordElapsed: 0, localError: null });
}

/** Updates the live Speak recording timer in seconds. */
export function setSpeakElapsed(seconds: number): void {
  sessions.speak.setState({ recordElapsed: seconds });
}

/** Stores a new validated Speak recording, revoking any previous clip and resetting operationId. */
export function acceptSpeakClip(clip: RecordedClip): void {
  revokeClip(sessions.speak.getState().recorded);
  sessions.speak.setState({
    recording: false,
    recordElapsed: 0,
    recorded: clip,
    localError: null,
    pendingOperationId: null,
    sent: null,
  });
}

/** Ends Speak recording with a local precheck or microphone error, keeping any prior clip. */
export function failSpeakRecording(message: string): void {
  sessions.speak.setState({
    recording: false,
    recordElapsed: 0,
    localError: message,
  });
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
