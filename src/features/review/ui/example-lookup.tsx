'use client';

// The word lookup shared by the Speak and Spell examples (.docs/design/screens.md, Speak and
// Spell): words on either side of a blank can be looked up, also with Select words and `w`; a
// selection that reaches into a blank says `Select words on one side of the blank.` and asks
// nothing. The prompts differ only in the lookup kind, the disabled state and the lead.
import { useCallback, useRef, type ReactNode } from 'react';
import type { CarouselExample, TextRangeChoice } from '../../../lib/ui/example-carousel.tsx';
import { useLookupBridge, type ExampleLookupContext } from '../../../lib/ui/lookup-bridge.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import { isShown, touchesGap, type ClozeSegment } from '../domain/cloze.ts';
import { cancelReviewAutoAdvance } from './review-auto-advance.ts';
import { SelectWordsButton } from './select-words-button.tsx';

export const HIDDEN_WORD = 'Select words on one side of the blank.';

const WORD = /[\p{L}\p{N}]/u;

/** The parts of an example a person can choose words from: the text around its blanks. */
export function choosableParts(segments: readonly ClozeSegment[]) {
  return segments.filter(isShown).filter((segment) => WORD.test(segment.text));
}

type ExampleLookupOptions = {
  cardId: string;
  /** The lookup kind of the examples as they are shown now. */
  kind: Extract<ExampleLookupContext, { cardId: string }>['kind'];
  /** The example the carousel shows, with its blanks as `segments` while it has any. */
  shown: CarouselExample | undefined;
  disabled: boolean;
};

type ExampleLookup = {
  canOpenSelection: boolean;
  openSelectionFromButton: () => void;
  onLookUp: ((example: CarouselExample, range: TextRangeChoice) => void) | undefined;
  selectWords: ReactNode;
};

export function useExampleLookup({
  cardId,
  kind,
  shown,
  disabled,
}: ExampleLookupOptions): ExampleLookup {
  const bridge = useLookupBridge();
  const selectWordsRef = useRef<HTMLButtonElement>(null);
  const lookupOf = useCallback(
    (exampleId: string): ExampleLookupContext =>
      ({ kind, cardId, exampleId }) as ExampleLookupContext,
    [cardId, kind],
  );
  const openSelection = useCallback(
    (anchor: HTMLElement) => {
      if (!shown || disabled) {
        return;
      }
      cancelReviewAutoAdvance({ stopAudio: true });
      bridge?.openSelectionTool({
        anchor,
        context: {
          kind: 'example',
          lookup: lookupOf(shown.id),
          text: shown.text,
          ...(shown.segments ? { segments: choosableParts(shown.segments) } : {}),
        },
      });
    },
    [bridge, disabled, lookupOf, shown],
  );
  const openSelectionFromButton = useCallback(() => {
    if (selectWordsRef.current) {
      openSelection(selectWordsRef.current);
    }
  }, [openSelection]);
  const onLookUp = disabled
    ? undefined
    : (example: CarouselExample, range: TextRangeChoice) => {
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
      };

  return {
    canOpenSelection: Boolean(bridge && shown),
    openSelectionFromButton,
    onLookUp,
    selectWords: (
      <SelectWordsButton
        buttonRef={selectWordsRef}
        disabled={!bridge || disabled}
        onOpen={openSelection}
      />
    ),
  };
}
