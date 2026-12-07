'use client';

// The Translate question (.docs/design/screens.md, Translate, screens 46–47 and 63): the English
// lemma in large type, the part of speech, the examples as they are (nothing hidden or
// highlighted) with the Select words button, the arrows with `1 / N`, and the four options, each
// a Chinese meaning with its part of speech below. A chosen option shows pressed. Once the answer
// is sent the options are read-only; after a wrong answer the chosen option turns red with a
// cross. Every word of the examples can be looked up in the card's example.
import { useCallback, useEffect, useRef } from 'react';
import { ExampleCarousel } from '../../../lib/ui/example-carousel.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  blurOnPointerClick,
  hasModifier,
  hasOpenOverlay,
  isPlainKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { useLookupBridge } from '../../../lib/ui/lookup-bridge.ts';
import type { TranslateOption, TranslateQuestion } from './review-api.ts';
import {
  chooseOption,
  isLocked,
  sessionOf,
  showExample,
  useSession,
  type ReviewSession,
} from './review-session.ts';
import { handleExampleNavigationKey, isReviewShortcutIgnored } from './review-shortcuts.ts';
import { SelectWordsButton } from './select-words-button.tsx';

/** The option a wrong answer chose, or null. */
function wrongChoice(session: ReviewSession): string | null {
  const { outcome, sent } = session;
  if (
    outcome?.kind !== 'answered' ||
    outcome.result.result !== 'incorrect' ||
    sent?.mode !== 'translate'
  ) {
    return null;
  }
  return 'optionId' in sent.answer ? sent.answer.optionId : null;
}

const optionClass =
  'flex min-h-11 w-full items-center gap-2 rounded border border-line bg-surface px-2.5 py-[7px] text-left text-[13px] aria-pressed:border-accent aria-pressed:bg-soft disabled:opacity-45';
const wrongClass =
  'border-danger! bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))]! text-danger opacity-100!';

const OPTION_KEYS = new Set(['1', '2', '3', '4']);

function optionIndexForKey(event: KeyboardEvent): number | null {
  if (
    event.defaultPrevented ||
    hasModifier(event) ||
    !OPTION_KEYS.has(event.key) ||
    hasOpenOverlay() ||
    isTextEditableTarget(event.target)
  ) {
    return null;
  }
  return Number(event.key) - 1;
}

function Options({ options }: { options: TranslateOption[] }) {
  const chosen = useSession('translate', (session) => session.optionId);
  const locked = useSession('translate', isLocked);
  const wrong = useSession('translate', wrongChoice);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (locked) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isLocked(sessionOf('translate').getState())) {
        return;
      }
      const index = optionIndexForKey(event);
      if (index === null) {
        return;
      }
      const option = options[index];
      if (option) {
        event.preventDefault();
        chooseOption('translate', option.id);
        buttonRefs.current[index]?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [locked, options]);

  return (
    <div role="group" aria-label="Options" className="mt-2.5 grid gap-1.5">
      {options.map((option, index) => (
        <button
          key={option.id}
          ref={(element) => {
            buttonRefs.current[index] = element;
          }}
          type="button"
          data-translate-option
          aria-pressed={chosen === option.id}
          disabled={locked}
          className={`${optionClass} ${wrong === option.id ? wrongClass : ''}`}
          onClick={(event) => {
            blurOnPointerClick(event);
            chooseOption('translate', option.id);
          }}
        >
          <span className="min-w-0 flex-1">
            <span className="block">{option.meaningZh}</span>
            <small className="block text-[11px] text-muted">{option.pos}</small>
          </span>
          {wrong === option.id ? <Icon name="x" /> : null}
        </button>
      ))}
    </div>
  );
}

export function TranslatePrompt({ question }: { question: TranslateQuestion }) {
  const bridge = useLookupBridge();
  const selectWordsRef = useRef<HTMLButtonElement>(null);
  const index = useSession('translate', (session) => session.exampleIndex);
  const examples = question.examples.map((example) => ({ ...example, targetRanges: [] }));
  const shownIndex = Math.min(index, Math.max(0, examples.length - 1));
  const shown = examples[shownIndex];
  const shownExample = question.examples[shownIndex];
  const lookupOf = useCallback(
    (exampleId: string) => ({
      kind: 'vocabulary-example' as const,
      cardId: question.cardId,
      exampleId,
    }),
    [question.cardId],
  );
  const openSelection = useCallback(
    (anchor: HTMLElement) => {
      if (!shownExample) {
        return;
      }
      bridge?.openSelectionTool({
        anchor,
        context: {
          kind: 'example',
          lookup: lookupOf(shownExample.id),
          text: shownExample.text,
        },
      });
    },
    [bridge, lookupOf, shownExample],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isReviewShortcutIgnored(event)) {
        return;
      }
      if (
        handleExampleNavigationKey(event, {
          mode: 'translate',
          index: shownIndex,
          count: question.examples.length,
        })
      ) {
        return;
      }
      if (isPlainKey(event, 'w') && bridge && shownExample && selectWordsRef.current) {
        event.preventDefault();
        openSelection(selectWordsRef.current);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [bridge, openSelection, question.examples.length, shownExample, shownIndex]);

  return (
    <>
      <p lang="en" className="truncate text-xl leading-[1.4] font-semibold">
        {question.lemma}
      </p>
      <p className="text-[11px] text-muted">{question.pos}</p>
      <ExampleCarousel
        examples={examples}
        index={shownIndex}
        onIndexChange={(next) => showExample('translate', next)}
        onLookUp={(example, range) =>
          bridge?.lookUp({
            context: lookupOf(example.id),
            contextText: example.text,
            selection: range,
          })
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
      <Options options={question.options} />
    </>
  );
}
