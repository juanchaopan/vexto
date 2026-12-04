'use client';

// Reader keyboard shortcuts (.docs/design/screens.md, 焦点与键鼠操作): Space toggles whole-article
// playback when focus is on the page, text, progress slider or any sentence play button, leaving
// other controls to activate natively. ArrowUp and ArrowDown step sentences across the article
// (including when the progress slider has focus, while ArrowLeft and ArrowRight keep native slider
// adjustment). All shortcuts pause while any overlay is open, a modifier key is held, or focus sits
// in a text-editable control.
import { useEffect } from 'react';
import {
  hasModifier,
  hasOpenOverlay,
  isInteractiveTarget,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { stepSentence, toggle } from './player.ts';

function isRangeInput(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement && target.type === 'range';
}

function isSentencePlayButton(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-sentence-play]') !== null;
}

function isSpaceForReader(target: EventTarget | null): boolean {
  return !isInteractiveTarget(target) || isRangeInput(target) || isSentencePlayButton(target);
}

const READER_KEYS = new Set([' ', 'ArrowUp', 'ArrowDown']);

function shouldIgnoreShortcut(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    hasModifier(event) ||
    !READER_KEYS.has(event.key) ||
    hasOpenOverlay() ||
    isTextEditableTarget(event.target)
  );
}

function handleSpace(event: KeyboardEvent): void {
  if (!isSpaceForReader(event.target)) {
    return;
  }
  event.preventDefault();
  if (!event.repeat) {
    toggle();
  }
}

/** Handles one document keydown event while the loaded reader is mounted. */
function handleReaderKeyDown(event: KeyboardEvent): void {
  if (shouldIgnoreShortcut(event)) {
    return;
  }
  if (event.key === ' ') {
    handleSpace(event);
    return;
  }
  event.preventDefault();
  stepSentence(event.key === 'ArrowUp' ? -1 : 1);
}

/** Registers reader keyboard shortcuts on document for as long as the reader is mounted. */
export function useReaderShortcuts(): void {
  useEffect(() => {
    document.addEventListener('keydown', handleReaderKeyDown);
    return () => {
      document.removeEventListener('keydown', handleReaderKeyDown);
    };
  }, []);
}
