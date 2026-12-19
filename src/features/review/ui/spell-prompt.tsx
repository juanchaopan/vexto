'use client';

// The Spell question (.docs/design/screens.md, Spell, screens 43–45): the Chinese meaning in large
// type, the part of speech, `Play example` with the Select words button, the examples with a
// blank for the hidden word, the arrows with `1 / N`, and the `Your answer` field. Play example
// plays the whole example the arrows show, hidden word included; the audio is asked for by the
// card and example IDs only. The field turns off capitals, correction and spell checking, takes
// at most 80 characters and is read-only once the answer is sent. Words on either side of a blank
// can be looked up; a selection that reaches into a blank says
// `Select words on one side of the blank.` and asks nothing.
import {
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { ExampleCarousel } from '../../../lib/ui/example-carousel.tsx';
import {
  blurEditableOnEscape,
  hasModifier,
  hasOpenOverlay,
  isComposingEvent,
  isPageShortcutIgnored,
  isPlainKey,
} from '../../../lib/ui/keyboard.ts';
import { useLookupBridge, type ExampleLookupContext } from '../../../lib/ui/lookup-bridge.ts';
import { useSpeech } from '../../../lib/ui/speech-audio.ts';
import { SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import { showToast } from '../../../lib/ui/toast.tsx';
import { useDocumentKeyDown } from '../../../lib/ui/use-document-key.ts';
import { isShown, standInText, touchesGap, type ClozeSegment } from '../domain/cloze.ts';
import { SPELL_ANSWER_MAX_LENGTH } from '../domain/spelling.ts';
import { PlayExampleButton } from './play-example-button.tsx';
import type { SpellQuestion } from './review-api.ts';
import { cancelReviewAutoAdvance } from './review-auto-advance.ts';
import { isLocked, sessionOf, showExample, useSession, writeAnswer } from './review-session.ts';
import { handleExampleNavigationKey, playExampleAudio } from './review-shortcuts.ts';
import { SelectWordsButton } from './select-words-button.tsx';

export const HIDDEN_WORD = 'Select words on one side of the blank.';

const WORD = /[\p{L}\p{N}]/u;

/** The parts of an example a person can choose words from: the text around its blanks. */
export function choosableParts(segments: readonly ClozeSegment[]) {
  return segments.filter(isShown).filter((segment) => WORD.test(segment.text));
}

function toCarouselExamples(examples: SpellQuestion['examples']) {
  return examples.map((example) => ({
    id: example.id,
    text: standInText(example.segments),
    targetRanges: [],
    segments: example.segments,
  }));
}

function cancelAutoAdvanceBeforePlay(): void {
  cancelReviewAutoAdvance({ stopAudio: false });
}

type AnswerFieldProps = {
  inputRef: RefObject<HTMLInputElement | null>;
  onPlayExample: () => void;
};

function handleAnswerEnterKey(
  event: ReactKeyboardEvent<HTMLInputElement>,
  onPlayExample: () => void,
): void {
  const overlayOpen = hasOpenOverlay();
  if (event.shiftKey || overlayOpen) {
    event.preventDefault();
  }
  if (event.shiftKey && !overlayOpen && !event.repeat) {
    onPlayExample();
  }
}

function handleAnswerFieldKeyDown(
  event: ReactKeyboardEvent<HTMLInputElement>,
  onPlayExample: () => void,
): void {
  if (event.defaultPrevented || hasModifier(event) || isComposingEvent(event)) {
    return;
  }
  if (event.key === 'Enter') {
    handleAnswerEnterKey(event, onPlayExample);
    return;
  }
  if (!event.shiftKey && event.key === 'Escape' && !hasOpenOverlay()) {
    blurEditableOnEscape(event.nativeEvent);
  }
}

function AnswerField({ inputRef, onPlayExample }: AnswerFieldProps) {
  const text = useSession('spell', (session) => session.text);
  const locked = useSession('spell', isLocked);

  useEffect(() => {
    if (
      isLocked(sessionOf('spell').getState()) ||
      hasOpenOverlay() ||
      !window.matchMedia?.('(pointer: fine)').matches
    ) {
      return;
    }
    inputRef.current?.focus({ preventScroll: true });
  }, [inputRef]);

  return (
    <label className="mt-[22px] grid gap-1 text-[11px] text-muted">
      Your answer
      <input
        ref={inputRef}
        className="mt-0.5 min-h-11 w-full rounded border border-line bg-surface px-3 text-base text-ink read-only:text-muted"
        value={text}
        maxLength={SPELL_ANSWER_MAX_LENGTH}
        readOnly={locked}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="send"
        onChange={(event) => writeAnswer('spell', event.target.value)}
        onKeyDown={(event) => handleAnswerFieldKeyDown(event, onPlayExample)}
      />
    </label>
  );
}

type SpellShortcutContext = {
  shownIndex: number;
  examplesCount: number;
  hasShownExample: boolean;
  canOpenSelection: boolean;
  onPlayExample: () => void;
  onOpenSelection: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
};

function focusEditableSpellInput(input: HTMLInputElement | null): boolean {
  if (!input || input.readOnly || input.disabled || isLocked(sessionOf('spell').getState())) {
    return false;
  }
  input.focus();
  return true;
}

function handleSpellKey(event: KeyboardEvent, ctx: SpellShortcutContext): void {
  if (isPageShortcutIgnored(event)) {
    return;
  }
  if (
    handleExampleNavigationKey(event, {
      mode: 'spell',
      index: ctx.shownIndex,
      count: ctx.examplesCount,
    })
  ) {
    return;
  }
  if (isPlainKey(event, 'e') && ctx.hasShownExample) {
    event.preventDefault();
    ctx.onPlayExample();
  } else if (isPlainKey(event, 'w') && ctx.canOpenSelection) {
    event.preventDefault();
    ctx.onOpenSelection();
  } else if (isPlainKey(event, 'i') && focusEditableSpellInput(ctx.inputRef.current)) {
    event.preventDefault();
  }
}

function useSpellShortcuts(ctx: SpellShortcutContext): void {
  useDocumentKeyDown((event) => handleSpellKey(event, ctx));
}

export function SpellPrompt({ question }: { question: SpellQuestion }) {
  const bridge = useLookupBridge();
  const speech = useSpeech({ onBeforePlay: cancelAutoAdvanceBeforePlay });
  const inputRef = useRef<HTMLInputElement>(null);
  const selectWordsRef = useRef<HTMLButtonElement>(null);
  const index = useSession('spell', (session) => session.exampleIndex);
  const examples = toCarouselExamples(question.examples);
  const shownIndex = Math.min(index, Math.max(0, examples.length - 1));
  const shown = examples[shownIndex];
  const shownExample = question.examples[shownIndex];
  const lookupOf = useCallback(
    (exampleId: string): ExampleLookupContext => ({
      kind: 'spell-example',
      cardId: question.cardId,
      exampleId,
    }),
    [question.cardId],
  );
  const playCurrentExample = useCallback(() => {
    playExampleAudio(speech, question.cardId, shownExample?.id);
  }, [question.cardId, shownExample?.id, speech]);
  const openSelection = useCallback(
    (anchor: HTMLElement) => {
      if (!shownExample) {
        return;
      }
      cancelReviewAutoAdvance({ stopAudio: true });
      bridge?.openSelectionTool({
        anchor,
        context: {
          kind: 'example',
          lookup: lookupOf(shownExample.id),
          text: standInText(shownExample.segments),
          segments: choosableParts(shownExample.segments),
        },
      });
    },
    [bridge, lookupOf, shownExample],
  );
  const openSelectionFromButton = useCallback(() => {
    if (selectWordsRef.current) {
      openSelection(selectWordsRef.current);
    }
  }, [openSelection]);

  useSpellShortcuts({
    shownIndex,
    examplesCount: examples.length,
    hasShownExample: Boolean(shownExample),
    canOpenSelection: Boolean(bridge && shownExample),
    onPlayExample: playCurrentExample,
    onOpenSelection: openSelectionFromButton,
    inputRef,
  });

  return (
    <>
      <p className="text-xl leading-[1.4] font-medium">{question.meaningZh}</p>
      <p className="text-[11px] text-muted">{question.pos}</p>
      <ExampleCarousel
        examples={examples}
        index={shown ? shownIndex : 0}
        onIndexChange={(next) => showExample('spell', next)}
        onLookUp={(example, range) => {
          cancelReviewAutoAdvance({ stopAudio: true });
          if (touchesGap(example.segments ?? [], [range.start, range.end])) {
            showToast(HIDDEN_WORD);
            return;
          }
          bridge?.lookUp({
            context: lookupOf(example.id),
            contextText: example.text,
            selection: range,
          });
        }}
        lead={
          shown ? (
            <PlayExampleButton speech={speech} cardId={question.cardId} exampleId={shown.id} />
          ) : undefined
        }
        controls={
          shown ? (
            <SelectWordsButton
              buttonRef={selectWordsRef}
              disabled={!bridge}
              onOpen={openSelection}
            />
          ) : null
        }
      />
      <SpeechFailureRow speech={speech} />
      <AnswerField inputRef={inputRef} onPlayExample={playCurrentExample} />
    </>
  );
}
