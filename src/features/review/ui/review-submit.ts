'use client';

// Submitting an answer (.docs/design/screens.md, 复习 and 错误的显示). Speak submits recorded audio
// (or an empty answer when locally silent) automatically on release, Translate submits an option
// immediately on click or keys 1–4, and Submit/Enter in Speak, Spell, or unselected Translate
// submits an empty answer directly to be judged incorrect.
// A sent answer gets a new operationId; then:
//   - judged: the result row, and the answer stays read-only (Speak and Spell seed the client URL
//     cache from any ready `audio` attached to the verdict, then run the post-judgment word ->
//     current example -> auto-advance chain on dual slots unlocked synchronously on
//     release/submit/retry; Speak also suspends any cached microphone stream; Translate runs a
//     timed auto-advance without audio playback);
//   - invalid (Speak): yellow `Couldn't hear a word. Try again.`, progress and counts unchanged,
//     controls unlocked for re-recording;
//   - no response: the answer stays read-only with `Not saved. Reconnect to check the result.`,
//     and Retry sends the same operation again, which tells whether the first one was saved;
//   - CONFLICT: the question was answered on another device or its card changed, said in the
//     yellow row `This word changed on another device.`;
//   - NOT_FOUND: the card was deleted, `This word was deleted.`, and the next question comes;
//   - an access error the page changes for: the answer can be changed again and nothing more is
//     said, since the sign-in, no access or terms page takes the screen's place;
//   - another failure: the server saved nothing, so the answer can be changed again, and
//     `Couldn't save your answer.` offers Retry with the same answer when another try can help.
// Whatever may have changed the progress asks for the review counts again, drops inactive
// Vocabulary queries and refetches any active ones so their rounds and due times stay right. A
// submit that ends after the person moved on to another question or left the review screen changes
// nothing on screen.
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { leavesPage } from '../../../lib/api/access-handling.ts';
import { hasErrorCode, offersRetry } from '../../../lib/api/client.ts';
import { pauseAllAudio } from '../../../lib/ui/audio-focus.ts';
import { hasOpenOverlay } from '../../../lib/ui/keyboard.ts';
import { refreshReviewCounts } from '../../../lib/ui/review-counts.ts';
import {
  seedSpeechCache,
  unlockDualSpeechAudio,
  type SpeechCacheEntry,
} from '../../../lib/ui/speech-audio.ts';
import { dismissToast, showToast } from '../../../lib/ui/toast.tsx';
import type { ReviewableMode } from '../domain/schedule.ts';
import {
  requestSubmit,
  submitSpeakAnswer,
  type Question,
  type SentSubmission,
  type SpeakOutcome,
  type SpeakQuestion,
  type SubmitResult,
  type TranslateQuestion,
} from './review-api.ts';
import {
  answerOf,
  askNext,
  chosenOptionId,
  isLocked,
  isSpeakBusy,
  sessionOf,
  type ReviewSession,
} from './review-session.ts';
import {
  isReviewAutoAdvanceReserved,
  reserveReviewAutoAdvance,
  startReviewAutoAdvance,
  startTranslateAutoAdvance,
  TRANSLATE_AUTO_ADVANCE_CORRECT_MS,
  TRANSLATE_AUTO_ADVANCE_INCORRECT_MS,
  usesReviewAudioAutoAdvance,
} from './review-auto-advance.ts';
import { suspendSpeakMicrophoneForPlayback } from './speak-recorder.ts';

export const SUBMIT_FAILED = "Couldn't save your answer.";
export const DELETED = 'This word was deleted.';

/** Audio recorded on Hold-to-speak release, or null to submit an empty Speak answer. */
export type SpeakSubmitPayload = { audio: Blob; mimeType: string } | null;

function progressChanged(queryClient: QueryClient) {
  refreshReviewCounts(queryClient);
  queryClient.removeQueries({ queryKey: ['vocabulary'], type: 'inactive' });
  void queryClient.invalidateQueries({ queryKey: ['vocabulary'], refetchType: 'active' });
}

function buildSpeakSubmission(
  question: SpeakQuestion,
  payload: SpeakSubmitPayload = null,
): SentSubmission {
  return {
    operationId: crypto.randomUUID(),
    cardId: question.cardId,
    mode: 'speak',
    audio: payload?.audio ?? null,
    mimeType: payload?.mimeType ?? null,
  };
}

function buildTranslateSubmission(
  question: TranslateQuestion,
  optionId: string | null,
): SentSubmission {
  return {
    operationId: crypto.randomUUID(),
    cardId: question.cardId,
    mode: 'translate',
    answer: { optionId },
  };
}

function buildSubmission(state: ReviewSession, question: Question): SentSubmission {
  if (question.mode === 'speak') {
    return buildSpeakSubmission(question);
  }
  if (question.mode === 'spell') {
    return {
      operationId: crypto.randomUUID(),
      cardId: question.cardId,
      mode: 'spell',
      answer: { text: state.text },
    };
  }
  return buildTranslateSubmission(question, chosenOptionId(state));
}

function canRetrySubmission(state: ReviewSession, submission: SentSubmission): boolean {
  if (isLocked(state) || isSpeakBusy(state)) {
    return false;
  }
  return submission.mode !== 'speak' || state.sent === submission;
}

function lockedFailureKind(error: unknown): 'offline' | 'changed' | null {
  if (hasErrorCode(error, 'NO_RESPONSE')) {
    return 'offline';
  }
  if (hasErrorCode(error, 'CONFLICT')) {
    return 'changed';
  }
  return null;
}

function shownExampleId(question: Question, exampleIndex: number): string | null {
  if (question.mode === 'speak') {
    const shownIndex = Math.max(
      0,
      Math.min(exampleIndex, Math.max(0, question.exampleIds.length - 1)),
    );
    return question.exampleIds[shownIndex] ?? null;
  }
  if (question.mode === 'spell') {
    const shownIndex = Math.max(
      0,
      Math.min(exampleIndex, Math.max(0, question.examples.length - 1)),
    );
    return question.examples[shownIndex]?.id ?? null;
  }
  return null;
}

type JudgedOutcomeContext = {
  mode: ReviewableMode;
  queryClient: QueryClient;
  question: Question;
  submission: SentSubmission;
  result: SubmitResult;
  submittedExampleIndex: number;
  autoAdvanceEpoch: number;
  current: () => boolean;
};

function shouldStartAutoAdvance(
  ctx: Pick<JudgedOutcomeContext, 'question' | 'submission' | 'autoAdvanceEpoch'>,
): boolean {
  return (
    ctx.question.mode === ctx.submission.mode &&
    isReviewAutoAdvanceReserved(ctx.autoAdvanceEpoch) &&
    !hasOpenOverlay()
  );
}

function seedReviewResultAudio(
  queryClient: QueryClient,
  cardId: string,
  audio: SubmitResult['audio'],
): void {
  if (!audio) {
    return;
  }
  const entries: SpeechCacheEntry[] = [];
  if (audio.word) {
    entries.push({
      locator: { kind: 'card-word', cardId },
      url: audio.word.url,
      expiresAt: audio.word.expiresAt,
    });
  }
  if (audio.examples) {
    for (const [exampleId, item] of Object.entries(audio.examples)) {
      entries.push({
        locator: { kind: 'card-example', cardId, exampleId },
        url: item.url,
        expiresAt: item.expiresAt,
      });
    }
  }
  if (entries.length > 0) {
    seedSpeechCache(queryClient, entries);
  }
}

function applyJudgedOutcome(ctx: JudgedOutcomeContext): void {
  const session = sessionOf(ctx.mode);
  session.setState({
    sending: false,
    outcome: { kind: 'answered', result: ctx.result },
    ...(ctx.submission.mode === 'speak' ? { sent: null } : {}),
  });
  if (usesReviewAudioAutoAdvance(ctx.submission.mode)) {
    seedReviewResultAudio(ctx.queryClient, ctx.submission.cardId, ctx.result.audio);
  }
  if (ctx.submission.mode === 'speak') {
    suspendSpeakMicrophoneForPlayback();
  }
  if (!shouldStartAutoAdvance(ctx)) {
    return;
  }
  const isCurrent = () => ctx.current() && !hasOpenOverlay();
  const onAdvance = () => askNext(ctx.mode);
  if (ctx.submission.mode === 'translate') {
    startTranslateAutoAdvance({
      delayMs:
        ctx.result.result === 'correct'
          ? TRANSLATE_AUTO_ADVANCE_CORRECT_MS
          : TRANSLATE_AUTO_ADVANCE_INCORRECT_MS,
      isCurrent,
      onAdvance,
    });
    return;
  }
  startReviewAutoAdvance({
    queryClient: ctx.queryClient,
    cardId: ctx.submission.cardId,
    exampleId: shownExampleId(ctx.question, ctx.submittedExampleIndex),
    isCurrent,
    onAdvance,
  });
}

function handleSubmitFailure(
  mode: ReviewableMode,
  error: unknown,
  submission: SentSubmission,
  again: () => void,
): void {
  const session = sessionOf(mode);
  const lockedKind = lockedFailureKind(error);
  if (lockedKind !== null) {
    session.setState({
      sending: false,
      outcome: { kind: lockedKind },
      ...(lockedKind === 'changed' && submission.mode === 'speak' ? { sent: null } : {}),
    });
    if (submission.mode === 'speak') {
      suspendSpeakMicrophoneForPlayback();
    }
    return;
  }
  if (hasErrorCode(error, 'NOT_FOUND')) {
    showToast(DELETED);
    askNext(mode);
    return;
  }
  session.setState({ sending: false, outcome: null, ...answerOf(submission) });
  if (!leavesPage(error)) {
    showToast(SUBMIT_FAILED, offersRetry(error) ? { retry: again } : {});
  }
}

export type Answering = {
  /** Sends the answer written or retained, or an empty Speak/Spell/Translate answer. */
  submit(): void;
  /** Sends a Speak recording (or empty answer when silent) directly on release. */
  submitSpeak(payload: SpeakSubmitPayload): void;
  /** Immediately selects and sends a Translate option. */
  submitTranslateOption(optionId: string): void;
  /** Sends the last submit again, as it was. */
  retry(): void;
};

function startSubmit(mode: ReviewableMode, submission: SentSubmission) {
  const session = sessionOf(mode);
  const { visit, exampleIndex: submittedExampleIndex } = session.getState();
  const current = () => {
    const state = session.getState();
    return state.active && state.visit === visit;
  };
  dismissToast();
  pauseAllAudio();
  const autoAdvanceEpoch = reserveReviewAutoAdvance();
  if (usesReviewAudioAutoAdvance(submission.mode)) {
    unlockDualSpeechAudio();
  }
  session.setState({
    sending: true,
    sent: submission,
    outcome: null,
    speakError: null,
    ...answerOf(submission),
  });
  return { submittedExampleIndex, autoAdvanceEpoch, current };
}

export function useAnswering(mode: ReviewableMode, question: Question): Answering {
  const queryClient = useQueryClient();
  const { mutateAsync } = useMutation({
    mutationFn: (submission: SentSubmission): Promise<SpeakOutcome> =>
      submission.mode === 'speak'
        ? submitSpeakAnswer(queryClient, submission)
        : requestSubmit(queryClient, submission),
  });
  const session = sessionOf(mode);

  const send = async (submission: SentSubmission): Promise<void> => {
    const { submittedExampleIndex, autoAdvanceEpoch, current } = startSubmit(mode, submission);
    try {
      const result = await mutateAsync(submission);
      if (result.result === 'invalid') {
        if (current()) {
          session.setState({
            sending: false,
            outcome: { kind: 'invalid' },
            sent: null,
          });
        }
        return;
      }
      progressChanged(queryClient);
      if (current()) {
        applyJudgedOutcome({
          mode,
          queryClient,
          question,
          submission,
          result,
          submittedExampleIndex,
          autoAdvanceEpoch,
          current,
        });
      }
    } catch (error) {
      if (hasErrorCode(error, 'CONFLICT') || hasErrorCode(error, 'NOT_FOUND')) {
        progressChanged(queryClient);
      }
      if (current()) {
        handleSubmitFailure(mode, error, submission, () => {
          const state = session.getState();
          if (current() && canRetrySubmission(state, submission)) {
            void send(submission);
          }
        });
      }
    }
  };

  return {
    submit() {
      const state = session.getState();
      if (isLocked(state) || isSpeakBusy(state)) {
        return;
      }
      void send(buildSubmission(state, question));
    },
    submitSpeak(payload: SpeakSubmitPayload) {
      const state = session.getState();
      if (question.mode !== 'speak' || isLocked(state) || isSpeakBusy(state)) {
        return;
      }
      void send(buildSpeakSubmission(question, payload));
    },
    submitTranslateOption(optionId: string) {
      const state = session.getState();
      if (question.mode !== 'translate' || isLocked(state) || isSpeakBusy(state)) {
        return;
      }
      void send(buildTranslateSubmission(question, optionId));
    },
    retry() {
      const state = session.getState();
      if (state.sent && !state.sending && !isSpeakBusy(state)) {
        void send(state.sent);
      }
    },
  };
}
