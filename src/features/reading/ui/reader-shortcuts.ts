'use client';

// Reader keyboard shortcuts (.docs/design/screens.md, 焦点与键鼠操作):
// - Space toggles whole-article playback when focus is on the page, text, progress slider or any
//   sentence play button, leaving other controls to activate natively.
// - ArrowUp and ArrowDown step sentences across the article (including when the progress slider
//   has focus, while ArrowLeft and ArrowRight keep native slider adjustment).
// - `a` opens sentence grammar analysis for the focused sentence, current highlighted sentence, or
//   first sentence, returning focus to that sentence's grammar button on close.
// - `w` opens the Select words helper pre-selecting that same target sentence.
// - `[` and `]` step playback speed down/up one notch within SPEEDS, clamped at both bounds.
// - `s` opens the playback speed popover in the player bar.
// - `n` advances to the next article when a continuous playback queue is active.
// - `b` returns to Articles while preserving list state and scroll position.
// All shortcuts pause while any overlay is open, a modifier key is held, or focus sits in a
// text-editable control.
import { useEffect, type RefObject } from 'react';
import { currentGrammar } from '../../../lib/ui/grammar-bridge.ts';
import {
  hasModifier,
  hasOpenOverlay,
  isInteractiveTarget,
  isPlainKey,
  isRangeInput,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { currentLookup } from '../../../lib/ui/lookup-bridge.ts';
import type { ReaderArticle } from './article-api.ts';
import { advance, stepSentence, stepSpeed, toggle } from './player.ts';
import { usePlayerStore } from './player-store.ts';

export type ReaderShortcutOptions = {
  article: ReaderArticle | null;
  articleRef: RefObject<HTMLElement | null>;
  selectWordsRef: RefObject<HTMLButtonElement | null>;
  speedTriggerRef: RefObject<HTMLButtonElement | null>;
  onBack: () => void;
};

function isSentencePlayButton(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-sentence-play]') !== null;
}

function isSpaceForReader(target: EventTarget | null): boolean {
  return !isInteractiveTarget(target) || isRangeInput(target) || isSentencePlayButton(target);
}

function rowIndexFrom(node: EventTarget | null): number | null {
  if (!(node instanceof Element)) {
    return null;
  }
  const raw = node.closest<HTMLElement>('[data-sentence-row]')?.dataset.sentenceRow;
  if (raw === undefined) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : null;
}

/**
 * Resolves the target choice index in `article.sentences`: (1) sentence containing the focused
 * element, (2) currently highlighted sentence in the player for this article, (3) first sentence.
 */
function targetChoiceIndex(article: ReaderArticle, eventTarget: EventTarget | null): number {
  const focused = rowIndexFrom(eventTarget) ?? rowIndexFrom(document.activeElement);
  if (focused !== null) {
    const match = article.sentences.findIndex((sentence) => sentence.index === focused);
    if (match !== -1) {
      return match;
    }
  }
  const player = usePlayerStore.getState();
  const highlighted =
    player.article?.id === article.id && (player.status !== 'idle' || player.started);
  if (highlighted && player.sentence >= 0 && player.sentence < article.sentences.length) {
    return player.sentence;
  }
  return 0;
}

function isQueuedForArticle(articleId: string): boolean {
  const { article, queue, queueIndex } = usePlayerStore.getState();
  return article?.id === articleId && queue !== null && queue[queueIndex] === articleId;
}

function openGrammarForTarget(
  article: ReaderArticle,
  articleRef: RefObject<HTMLElement | null>,
  eventTarget: EventTarget | null,
): void {
  const sentence = article.sentences[targetChoiceIndex(article, eventTarget)];
  const bridge = currentGrammar();
  if (!sentence || !bridge) {
    return;
  }
  const trigger =
    articleRef.current?.querySelector<HTMLButtonElement>(
      `[data-sentence-grammar="${sentence.index}"]`,
    ) ?? null;
  bridge.openGrammar({
    articleId: article.id,
    sentenceIndex: sentence.index,
    sentenceText: sentence.text,
    trigger,
    keyboardOpened: true,
  });
}

function openSelectionForTarget(
  article: ReaderArticle,
  selectWordsRef: RefObject<HTMLButtonElement | null>,
  eventTarget: EventTarget | null,
): void {
  const bridge = currentLookup();
  const anchor = selectWordsRef.current;
  if (!bridge || !anchor) {
    return;
  }
  bridge.openSelectionTool({
    anchor,
    initialChoice: targetChoiceIndex(article, eventTarget),
    context: { kind: 'article', articleId: article.id, sentences: article.sentences },
  });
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

function shouldIgnoreReaderKey(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    hasModifier(event) ||
    hasOpenOverlay() ||
    isTextEditableTarget(event.target)
  );
}

function handlePlaybackAndSpeedKey(
  event: KeyboardEvent,
  article: ReaderArticle,
  speedTriggerRef: RefObject<HTMLButtonElement | null>,
): boolean {
  if (isPlainKey(event, '[')) {
    event.preventDefault();
    stepSpeed(-1);
    return true;
  }
  if (isPlainKey(event, ']')) {
    event.preventDefault();
    stepSpeed(1);
    return true;
  }
  if (isPlainKey(event, 's')) {
    event.preventDefault();
    speedTriggerRef.current?.click();
    return true;
  }
  if (isPlainKey(event, 'n') && isQueuedForArticle(article.id)) {
    event.preventDefault();
    void advance();
    return true;
  }
  return false;
}

function handleSingleKey(event: KeyboardEvent, options: ReaderShortcutOptions): void {
  const { article, articleRef, selectWordsRef, speedTriggerRef } = options;
  if (!article || event.repeat) {
    return;
  }
  if (handlePlaybackAndSpeedKey(event, article, speedTriggerRef)) {
    return;
  }
  if (isPlainKey(event, 'a')) {
    event.preventDefault();
    openGrammarForTarget(article, articleRef, event.target);
  } else if (isPlainKey(event, 'w')) {
    event.preventDefault();
    openSelectionForTarget(article, selectWordsRef, event.target);
  }
}

function handleArticleKey(event: KeyboardEvent, options: ReaderShortcutOptions): void {
  if (event.key === ' ') {
    handleSpace(event);
    return;
  }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    stepSentence(event.key === 'ArrowUp' ? -1 : 1, { allowAdvance: !event.repeat });
    return;
  }
  handleSingleKey(event, options);
}

function handleReaderKeyDown(event: KeyboardEvent, options: ReaderShortcutOptions): void {
  if (shouldIgnoreReaderKey(event)) {
    return;
  }
  if (isPlainKey(event, 'b') && !event.repeat) {
    event.preventDefault();
    options.onBack();
    return;
  }
  if (options.article) {
    handleArticleKey(event, options);
  }
}

/** Registers reader keyboard shortcuts on document for as long as the reader screen is mounted. */
export function useReaderShortcuts(options: ReaderShortcutOptions): void {
  const { article, articleRef, selectWordsRef, speedTriggerRef, onBack } = options;
  useEffect(() => {
    const current: ReaderShortcutOptions = {
      article,
      articleRef,
      selectWordsRef,
      speedTriggerRef,
      onBack,
    };
    const onKeyDown = (event: KeyboardEvent) => handleReaderKeyDown(event, current);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [article, articleRef, selectWordsRef, speedTriggerRef, onBack]);
}
