'use client';

// Shared keyboard-shortcut helpers for review prompts (.docs/design/screens.md, 焦点与键鼠操作,
// 词卡详情与复习页): example stepping with the standard `Example <n> of <N>` toast, and
// full-example audio playback.
import { handleExampleStepKey, stepExample } from '../../../lib/ui/example-carousel.tsx';
import type { Speech } from '../../../lib/ui/speech-audio.ts';
import type { ReviewableMode } from '../domain/schedule.ts';
import { showExample } from './review-session.ts';

/** Moves to the previous or next review example within bounds and announces `Example <n> of <N>`. */
export function stepReviewExample(
  mode: ReviewableMode,
  index: number,
  count: number,
  delta: -1 | 1,
): boolean {
  return stepExample(index, count, delta, (next) => showExample(mode, next));
}

export type ExampleNavigationOptions = {
  mode: ReviewableMode;
  index: number;
  count: number;
  disabled?: boolean;
};

/** Handles plain ArrowLeft / ArrowRight stepping for a review prompt's examples. */
export function handleExampleNavigationKey(
  event: KeyboardEvent,
  options: ExampleNavigationOptions,
): boolean {
  return handleExampleStepKey(event, {
    index: options.index,
    count: options.count,
    disabled: options.disabled,
    onStep: (next) => showExample(options.mode, next),
  });
}

/** Plays the full audio of a review example when not already generating. */
export function playExampleAudio(
  speech: Speech,
  cardId: string,
  exampleId: string | undefined,
): void {
  if (speech.pending === null && exampleId) {
    speech.play('example', { kind: 'card-example', cardId, exampleId });
  }
}
