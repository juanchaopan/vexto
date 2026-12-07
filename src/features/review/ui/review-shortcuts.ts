'use client';

// Shared keyboard-shortcut helpers for review prompts (.docs/design/screens.md, 焦点与键鼠操作,
// 词卡详情与复习页): guards for overlays, modifiers and text inputs, example stepping with the
// standard `Example <n> of <N>` toast, and full-example audio playback.
import {
  hasModifier,
  hasOpenOverlay,
  isPlainKey,
  isRangeInput,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import type { Speech } from '../../../lib/ui/speech-audio.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import type { ReviewableMode } from '../domain/schedule.ts';
import { showExample } from './review-session.ts';

/**
 * Whether a keyboard event should bypass page-level review shortcuts (handled elsewhere, repeated,
 * carrying Ctrl/Meta/Alt, while any overlay is open, or targeting a text-entry control).
 */
export function isReviewShortcutIgnored(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.repeat ||
    hasModifier(event) ||
    hasOpenOverlay() ||
    isTextEditableTarget(event.target)
  );
}

/** Moves to the previous or next review example within bounds and announces `Example <n> of <N>`. */
export function stepReviewExample(
  mode: ReviewableMode,
  index: number,
  count: number,
  delta: -1 | 1,
): boolean {
  const next = index + delta;
  if (next < 0 || next >= count) {
    return false;
  }
  showExample(mode, next);
  showToast(`Example ${next + 1} of ${count}`);
  return true;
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
  const delta = isPlainKey(event, 'ArrowLeft') ? -1 : isPlainKey(event, 'ArrowRight') ? 1 : null;
  if (delta === null || isRangeInput(event.target) || options.disabled || options.count <= 1) {
    return false;
  }
  event.preventDefault();
  stepReviewExample(options.mode, options.index, options.count, delta);
  return true;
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
