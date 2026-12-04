'use client';

// One review question with its answer (.docs/design/screens.md, 复习的共同部分 and screens 43–50,
// 63, 72–80): the prompt of its mode, the result row once the answer is sent, and the bottom row
// with `Round <n>`, the round a right answer reaches, and the main button: `Submit →` while
// answering (and after Speak invalid), `Next →` once the outcome is known, and `Retry` while the
// answer is unsaved for lack of a response. The result rows:
//   - right: `Correct · Next review in <time>`, or `Correct · Complete` on reaching the last round;
//   - wrong: `<right answer> · Try again in 10 mins`;
//   - invalid (Speak): `Couldn't hear a word. Try again.` in yellow;
//   - no response: `Not saved. Reconnect to check the result.` in red;
//   - changed elsewhere: `This word changed on another device.` in yellow.
// Enter on the keyboard submits while answering, advances on Next, or retries when offline,
// unless focus is on an independent control or an overlay is open.
import { useEffect } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { hasModifier, hasOpenOverlay, isTextEditableTarget } from '../../../lib/ui/keyboard.ts';
import { CHANGED_ELSEWHERE } from '../../../lib/ui/messages.ts';
import {
  RETRY_WAIT_MINUTES,
  waitToReach,
  type ReviewableMode,
  type Wait,
} from '../domain/schedule.ts';
import type { Question } from './review-api.ts';
import { askNext, sessionOf, useSession, type Outcome } from './review-session.ts';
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
export function resultRow(outcome: Outcome): Row {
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
  // No wait means the round reached completes the mode.
  const wait = waitToReach(result.round);
  return {
    tone: 'plain',
    text: wait ? `Correct · Next review in ${waitText(wait)}` : 'Correct · Complete',
  };
}

const tones: Record<Row['tone'], string> = {
  plain: 'bg-soft',
  error: 'bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))] text-danger',
  warn: 'bg-[color-mix(in_srgb,var(--color-warning)_12%,var(--color-surface))] text-warning',
};

function ResultRow({ mode }: { mode: ReviewableMode }) {
  const outcome = useSession(mode, (session) => session.outcome);
  const row = outcome ? resultRow(outcome) : null;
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
  const recording = useSession(mode, (session) => session.recording);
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
      disabled={sending || recording}
      aria-busy={sending || undefined}
    >
      Submit
      <Icon name={sending ? 'loader-circle' : 'arrow-right'} spin={sending} />
    </Button>
  );
}

function Prompt({ question }: { question: Question }) {
  if (question.mode === 'speak') {
    return <SpeakPrompt question={question} />;
  }
  if (question.mode === 'spell') {
    return <SpellPrompt question={question} />;
  }
  return <TranslatePrompt question={question} />;
}

const NON_INPUT_CONTROL_SELECTOR = 'button, a[href], select, textarea';
const ANY_CONTROL_SELECTOR = 'button, a[href], input, select, textarea';

function asElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

/**
 * Controls that keep their own native Enter activation after an outcome is shown. A read-only
 * text input (such as Spell's locked answer field) is excluded so pressing Enter advances or
 * retries immediately without tabbing away.
 */
function isIndependentControlForOutcome(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) {
    return false;
  }
  if (element.closest(NON_INPUT_CONTROL_SELECTOR) !== null) {
    return true;
  }
  const input = element.closest('input');
  if (input) {
    return !isTextEditableTarget(input) || !input.readOnly;
  }
  return isTextEditableTarget(element);
}

function isIndependentControlForAnswer(mode: ReviewableMode, target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) {
    return false;
  }
  if (
    mode === 'translate' &&
    element.closest('[data-translate-option][aria-pressed="true"]') !== null
  ) {
    return false;
  }
  return element.closest(ANY_CONTROL_SELECTOR) !== null;
}

function shouldIgnoreEnter(event: KeyboardEvent): boolean {
  return (
    event.key !== 'Enter' ||
    event.defaultPrevented ||
    event.repeat ||
    hasModifier(event) ||
    hasOpenOverlay()
  );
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
  const { sending, recording } = sessionOf(mode).getState();
  if (sending || recording || isIndependentControlForAnswer(mode, event.target)) {
    return;
  }
  event.preventDefault();
  answering.submit();
}

function useReviewEnterShortcut(mode: ReviewableMode, answering: Answering): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreEnter(event)) {
        return;
      }
      if (!handleOutcomeEnter(event, mode, answering)) {
        handleAnswerEnter(event, mode, answering);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [answering, mode]);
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
        <Prompt question={question} />
        <ResultRow mode={mode} />
      </div>
      <div className="mt-3 flex items-center justify-between gap-2.5 border-t border-line pt-2.5">
        <span className="text-[11px] whitespace-nowrap text-muted">Round {question.nextRound}</span>
        <MainButton mode={mode} retry={answering.retry} />
      </div>
    </form>
  );
}
