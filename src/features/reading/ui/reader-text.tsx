'use client';

// The article's text in the reader (.docs/design/screens.md, 阅读页上有什么): one row per sentence
// with its own play/pause button, more space between paragraphs, and the active sentence
// highlighted and scrolled into view as playback or stepping moves to it.
//
// Looking words up starts here (.docs/design/screens.md, 选词): a tap on a word, or a selection
// made by dragging the handles and let go, becomes a lookup target in the article's context: the
// sentences the selection touches, their text and the selection's place in it. The target goes to
// the lookup bridge of src/lib/ui/lookup-bridge.ts; without a bridge nothing happens. The text is
// marked as lookup text, so pressing it does not count as pressing outside an explanation.
import { useEffect, useRef, type MouseEvent, type RefObject } from 'react';
import { useGrammarBridge } from '../../../lib/ui/grammar-bridge.ts';
import { Icon } from '../../../lib/ui/icon.tsx';
import { blurOnPointerClick } from '../../../lib/ui/keyboard.ts';
import { useLookupBridge, type LookupBridge } from '../../../lib/ui/lookup-bridge.ts';
import { useTextSelectionRelease } from '../../../lib/ui/text-selection.ts';
import {
  articleSelection,
  wordPieces,
  type ReadingSentence,
  type SentencePoint,
} from '../domain/reading.ts';

export type ReaderTextProps = {
  articleId: string;
  sentences: readonly ReadingSentence[];
  /** The highlighted sentence, or null when none is. */
  active: number | null;
  /** Whether the article is actively playing or loading audio. */
  playing: boolean;
  onPlaySentence: (index: number) => void;
};

function sentenceButtonLabel(index: number, isActive: boolean, isPlayingThis: boolean): string {
  if (isPlayingThis) {
    return `Pause article at sentence ${index + 1}`;
  }
  return isActive ? `Resume from sentence ${index + 1}` : `Play from sentence ${index + 1}`;
}

function sentenceRow(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  return element?.closest<HTMLElement>('[data-sentence]') ?? null;
}

/** Where a point of the page's selection falls: the sentence and the offset in its text. */
function pointOf(node: Node, offset: number): SentencePoint | null {
  const row = sentenceRow(node);
  if (!row) {
    return null;
  }
  const range = document.createRange();
  range.setStart(row, 0);
  range.setEnd(node, offset);
  return { sentence: Number(row.dataset.sentence), offset: range.toString().length };
}

function lookUpRange(
  bridge: LookupBridge,
  articleId: string,
  sentences: readonly ReadingSentence[],
  anchor: SentencePoint,
  focus: SentencePoint,
) {
  const selection = articleSelection(sentences, anchor, focus);
  if (selection) {
    bridge.lookUp({
      context: {
        kind: 'article',
        articleId,
        firstSentence: selection.firstSentence,
        lastSentence: selection.lastSentence,
      },
      contextText: selection.contextText,
      selection: { start: selection.start, end: selection.end },
    });
  }
}

/** Sends a finished drag selection inside the text to the lookup bridge. */
function useSelectionLookup(
  container: RefObject<HTMLDivElement | null>,
  articleId: string,
  sentences: readonly ReadingSentence[],
  bridge: LookupBridge | null,
) {
  useTextSelectionRelease(
    container,
    bridge
      ? (range) => {
          const start = pointOf(range.startContainer, range.startOffset);
          const end = pointOf(range.endContainer, range.endOffset);
          if (start && end) {
            lookUpRange(bridge, articleId, sentences, start, end);
          }
        }
      : undefined,
  );
}

type SentenceRowProps = {
  sentence: ReadingSentence;
  isActive: boolean;
  isPlayingThis: boolean;
  newParagraph: boolean;
  onPlaySentence: (index: number) => void;
  onAnalyzeSentence: (
    sentence: ReadingSentence,
    trigger: HTMLButtonElement,
    keyboard: boolean,
  ) => void;
  onTapWord: (event: MouseEvent<HTMLElement>) => void;
};

function SentenceRow({
  sentence,
  isActive,
  isPlayingThis,
  newParagraph,
  onPlaySentence,
  onAnalyzeSentence,
  onTapWord,
}: SentenceRowProps) {
  const toolColor = isActive ? 'text-accent' : 'text-muted';
  return (
    <div
      data-sentence-row={sentence.index}
      data-active={isActive || undefined}
      className={`my-1 grid grid-cols-[44px_minmax(0,1fr)] items-start gap-[3px] rounded-[3px] px-px py-0.5 data-active:bg-soft data-active:shadow-[inset_2px_0_var(--color-accent)] ${newParagraph ? 'mt-[17px]' : ''}`}
    >
      <div className="grid content-start">
        <button
          type="button"
          data-sentence-play={sentence.index}
          data-inset-focus
          className={`inline-flex min-h-11 w-11 items-center justify-center rounded ${toolColor}`}
          aria-label={sentenceButtonLabel(sentence.index, isActive, isPlayingThis)}
          onClick={(event) => {
            blurOnPointerClick(event);
            onPlaySentence(sentence.index);
          }}
        >
          <Icon name={isPlayingThis ? 'pause' : 'play'} />
        </button>
        <button
          type="button"
          data-sentence-grammar={sentence.index}
          data-inset-focus
          className={`inline-flex min-h-11 w-11 items-center justify-center rounded ${toolColor}`}
          aria-label={`Analyze sentence ${sentence.index + 1}`}
          onClick={(event) => {
            blurOnPointerClick(event);
            onAnalyzeSentence(sentence, event.currentTarget, event.detail === 0);
          }}
        >
          <Icon name="list-tree" />
        </button>
      </div>
      <p
        data-sentence={sentence.index}
        className="py-1.5 text-base leading-[1.8]"
        onClick={onTapWord}
      >
        {wordPieces(sentence.text).map((piece, pieceIndex) =>
          piece.kind === 'word' ? (
            <span key={pieceIndex} data-word-start={piece.start} data-word-end={piece.end}>
              {piece.text}
            </span>
          ) : (
            piece.text
          ),
        )}
      </p>
    </div>
  );
}

export function ReaderText({
  articleId,
  sentences,
  active,
  playing,
  onPlaySentence,
}: ReaderTextProps) {
  const container = useRef<HTMLDivElement>(null);
  const bridge = useLookupBridge();
  const grammarBridge = useGrammarBridge();
  useSelectionLookup(container, articleId, sentences, bridge);

  useEffect(() => {
    if (active === null) {
      return;
    }
    const row = container.current?.querySelector(`[data-sentence-row="${active}"]`);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    row?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [active]);

  const onTapWord = (event: MouseEvent<HTMLElement>) => {
    const word = (event.target as Element).closest<HTMLElement>('[data-word-start]');
    const row = sentenceRow(word);
    if (!bridge || !word || !row || !window.getSelection()?.isCollapsed) {
      return;
    }
    const sentence = Number(row.dataset.sentence);
    lookUpRange(
      bridge,
      articleId,
      sentences,
      { sentence, offset: Number(word.dataset.wordStart) },
      { sentence, offset: Number(word.dataset.wordEnd) },
    );
  };

  const onAnalyzeSentence = (
    sentence: ReadingSentence,
    trigger: HTMLButtonElement,
    keyboardOpened: boolean,
  ) => {
    grammarBridge?.openGrammar({
      articleId,
      sentenceIndex: sentence.index,
      sentenceText: sentence.text,
      trigger,
      keyboardOpened,
    });
  };

  return (
    <div ref={container} data-lookup-text className="px-2 py-[9px] select-text">
      {sentences.map((sentence, index) => {
        const isActive = active === sentence.index;
        return (
          <SentenceRow
            key={sentence.index}
            sentence={sentence}
            isActive={isActive}
            isPlayingThis={playing && isActive}
            newParagraph={
              index > 0 && sentence.paragraphIndex !== sentences[index - 1].paragraphIndex
            }
            onPlaySentence={onPlaySentence}
            onAnalyzeSentence={onAnalyzeSentence}
            onTapWord={onTapWord}
          />
        );
      })}
    </div>
  );
}
