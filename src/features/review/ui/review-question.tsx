'use client';

// One review question with its answer (.docs/design/screens.md, 复习的共同部分 and screens 43–50,
// 63, 72–80): the prompt of its mode, the result row once the answer is sent, and the bottom row
// with `Round <n>`, the round a right answer reaches, and the main button: `Submit →` while
// answering (and after Speak invalid), `Next →` once the outcome is known, and `Retry` while the
// answer is unsaved for lack of a response. The result rows:
//   - right (Spell / Translate): `Correct · Next review in <time>`, or `Correct · Complete` on
//     reaching the last round;
//   - right (Speak): `Correct · <right answer> · Next review in <time>`, or
//     `Correct · <right answer> · Complete` on reaching the last round;
//   - wrong: `<right answer> · Try again in 10 mins`;
//   - invalid (Speak): `Couldn't hear a word. Try again.` in yellow;
//   - no response: `Not saved. Reconnect to check the result.` in red;
//   - changed elsewhere: `This word changed on another device.` in yellow.
// Enter on the keyboard submits while answering, advances on Next, or retries when offline,
// unless focus is on an independent control or an overlay is open.
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasOpenOverlay,
  isInteractiveTarget,
  isPlainKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { CHANGED_ELSEWHERE } from '../../../lib/ui/messages.ts';
import { useDocumentKeyDown } from '../../../lib/ui/use-document-key.ts';
import {
  RETRY_WAIT_MINUTES,
  waitToReach,
  type ReviewableMode,
  type Wait,
} from '../domain/schedule.ts';
import type { Question } from './review-api.ts';
import { askNext, isSpeakBusy, sessionOf, useSession, type Outcome } from './review-session.ts';
import { useAnswering, type Answering } from './review-submit.ts';
import { SpeakPrompt } from './speak-prompt.tsx';
import { SpellPrompt } from './spell-prompt.tsx';
import { TranslatePrompt } from './translate-prompt.tsx';

export const NOT_SAVED = 'Not saved. Reconnect to check the result.';
export const COULD_NOT_HEAR = "Couldn't hear a word. Try again.";

/** A wait as the result row says it: `4 days`, `1 day`, `10 mins`. */
export function waitText(wait: Wait): string {
  const unit = wait.unit === 'day' ? 'day' : 'min';
  return `${wait.amount} ${unit}${wait.amount === 1 ? '' : 's'}`;
}

type Row = { tone: 'plain' | 'error' | 'warn'; text: string };

/** What the result row says about an outcome. */
export function resultRow(outcome: Outcome, mode: ReviewableMode): Row {
  if (outcome.kind === 'offline') {
    return { tone: 'error', text: NOT_SAVED };
  }
  if (outcome.kind === 'changed') {
    return { tone: 'warn', text: CHANGED_ELSEWHERE };
  }
  if (outcome.kind === 'invalid') {
    return { tone: 'warn', text: COULD_NOT_HEAR };
  }
  const { result } = outcome;
  if (result.result === 'incorrect') {
    const wait = waitText({ unit: 'minute', amount: RETRY_WAIT_MINUTES });
    return { tone: 'plain', text: `${result.answer} · Try again in ${wait}` };
  }
  // No wait means the round reached completes the mode. Speak includes the target word so the
  // learner can confirm its spelling after answering from meaning and audio alone.
  const wait = waitToReach(result.round);
  const tail = wait ? `Next review in ${waitText(wait)}` : 'Complete';
  return {
    tone: 'plain',
    text: mode === 'speak' ? `Correct · ${result.answer} · ${tail}` : `Correct · ${tail}`,
  };
}

const tones: Record<Row['tone'], string> = {
  plain: 'bg-soft',
  error: 'bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))] text-danger',
  warn: 'bg-[color-mix(in_srgb,var(--color-warning)_12%,var(--color-surface))] text-warning',
};

function ResultRow({ mode }: { mode: ReviewableMode }) {
  const outcome = useSession(mode, (session) => session.outcome);
  const row = outcome ? resultRow(outcome, mode) : null;
  return (
    <div role="status" className="mt-[13px] min-h-0 empty:hidden">
      {row ? (
        <p className={`rounded px-[11px] py-[9px] text-xs ${tones[row.tone]}`}>{row.text}</p>
      ) : null}
    </div>
  );
}

function MainButton({ mode, retry }: { mode: ReviewableMode; retry: () => void }) {
  const outcome = useSession(mode, (session) => session.outcome);
  const sending = useSession(mode, (session) => session.sending);
  const busy = useSession(mode, isSpeakBusy);
  const wide = 'min-w-[90px]';
  if (outcome?.kind === 'offline') {
    return (
      <Button variant="primary" className={wide} disabled={sending} onClick={retry}>
        <Icon name={sending ? 'loader-circle' : 'refresh-cw'} spin={sending} />
        Retry
      </Button>
    );
  }
  if (outcome && outcome.kind !== 'invalid') {
    return (
      <Button variant="primary" className={wide} onClick={() => askNext(mode)}>
        Next
        <Icon name="arrow-right" />
      </Button>
    );
  }
  return (
    <Button
      type="submit"
      variant="primary"
      className={wide}
      disabled={sending || busy}
      aria-busy={sending || undefined}
    >
      Submit
      <Icon name={sending ? 'loader-circle' : 'arrow-right'} spin={sending} />
    </Button>
  );
}

function Prompt({
  question,
  onAutoSubmitSpeak,
  onSubmitTranslateOption,
}: {
  question: Question;
  onAutoSubmitSpeak: Answering['submitSpeak'];
  onSubmitTranslateOption: Answering['submitTranslateOption'];
}) {
  if (question.mode === 'speak') {
    return <SpeakPrompt question={question} onAutoSubmit={onAutoSubmitSpeak} />;
  }
  if (question.mode === 'spell') {
    return <SpellPrompt question={question} />;
  }
  return <TranslatePrompt question={question} onSubmitOption={onSubmitTranslateOption} />;
}

/**
 * Controls that keep their own native Enter activation after an outcome is shown. A read-only
 * text input (such as Spell's locked answer field) is excluded so pressing Enter advances or
 * retries immediately without tabbing away.
 */
function isIndependentControlForOutcome(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target instanceof HTMLInputElement && target.readOnly && isTextEditableTarget(target)) {
    return false;
  }
  return isInteractiveTarget(target) || isTextEditableTarget(target);
}

function isIndependentControlForAnswer(target: EventTarget | null): boolean {
  return target instanceof Element && (isInteractiveTarget(target) || isTextEditableTarget(target));
}

function shouldIgnoreEnter(event: KeyboardEvent): boolean {
  return !isPlainKey(event, 'Enter') || event.repeat || hasOpenOverlay();
}

function handleOutcomeEnter(
  event: KeyboardEvent,
  mode: ReviewableMode,
  answering: Answering,
): boolean {
  const { outcome, sending } = sessionOf(mode).getState();
  if (!outcome || outcome.kind === 'invalid') {
    return false;
  }
  if (isIndependentControlForOutcome(event.target)) {
    return true;
  }
  if (outcome.kind === 'offline') {
    if (!sending) {
      event.preventDefault();
      answering.retry();
    }
    return true;
  }
  event.preventDefault();
  askNext(mode);
  return true;
}

function handleAnswerEnter(event: KeyboardEvent, mode: ReviewableMode, answering: Answering): void {
  const session = sessionOf(mode).getState();
  if (session.sending || isSpeakBusy(session) || isIndependentControlForAnswer(event.target)) {
    return;
  }
  event.preventDefault();
  answering.submit();
}

function useReviewEnterShortcut(mode: ReviewableMode, answering: Answering): void {
  useDocumentKeyDown((event) => {
    if (shouldIgnoreEnter(event)) {
      return;
    }
    if (!handleOutcomeEnter(event, mode, answering)) {
      handleAnswerEnter(event, mode, answering);
    }
  });
}

export function ReviewQuestion({ mode, question }: { mode: ReviewableMode; question: Question }) {
  const answering = useAnswering(mode, question);
  useReviewEnterShortcut(mode, answering);
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        answering.submit();
      }}
    >
      <div className="flex-1 px-[3px] pt-2">
        <Prompt
          question={question}
          onAutoSubmitSpeak={answering.submitSpeak}
          onSubmitTranslateOption={answering.submitTranslateOption}
        />
        <ResultRow mode={mode} />
      </div>
      <div className="mt-3 flex items-center justify-between gap-2.5 border-t border-line pt-2.5">
        <span className="text-[11px] whitespace-nowrap text-muted">Round {question.nextRound}</span>
        <MainButton mode={mode} retry={answering.retry} />
      </div>
    </form>
  );
}
