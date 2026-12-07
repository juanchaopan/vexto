'use client';

// Card details (.docs/design/screens.md, 词卡详情, screens 42 and 70): the close button, the lemma
// once with Play word, the part of speech and the Chinese meaning; the examples as in an
// explanation, with Select words, Play example and Refresh, arrows and swipes; and the three
// progress groups. There is no delete button. Every word of an example can be looked up, and the
// explanation sits just above the screen's bottom edge.
//
// Closing goes back to Vocabulary as it was, with the focus on this card. A card that is gone,
// found when it loads, refreshes an example or plays audio, sends the person back to Vocabulary,
// which reads its list again, with `This word was deleted.`. Another failure to load shows in
// place of the card with Retry; the close button stays. A refresh refused with an access error
// the page changes for says nothing.
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { leavesPage } from '../../../lib/api/access-handling.ts';
import { hasErrorCode, offersRetry } from '../../../lib/api/client.ts';
import { Button } from '../../../lib/ui/button.tsx';
import { ExampleCarousel } from '../../../lib/ui/example-carousel.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasModifier,
  hasOpenOverlay,
  isPlainKey,
  isRangeInput,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { useLookupBridge, type LookupBridge } from '../../../lib/ui/lookup-bridge.ts';
import { CHANGED_ELSEWHERE, NEW_EXAMPLE_FAILED } from '../../../lib/ui/messages.ts';
import { useCloseTo } from '../../../lib/ui/navigation-history.tsx';
import { RetryStatus } from '../../../lib/ui/retry-status.tsx';
import { useSpeech, type Speech } from '../../../lib/ui/speech-audio.ts';
import { SpeechButton, SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import { showToast } from '../../../lib/ui/toast.tsx';
import { returnToVocabulary } from '../../../lib/ui/vocabulary-return.ts';
import { cardTitleSelector, VOCABULARY_PATH } from './paths.ts';
import { ProgressGroups } from './progress-groups.tsx';
import {
  cardKey,
  dropOtherLists,
  requestNewCardExample,
  useCard,
  type CardDetail,
  type CardExample,
} from './vocabulary-api.ts';

const LOAD_FAILED = "Couldn't load this word.";
const DELETED = 'This word was deleted.';

/** Back to Vocabulary, once, after the card turned out to be gone: the list is read again. */
function useWordDeleted() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const handled = useRef(false);
  return useCallback(() => {
    if (handled.current) {
      return;
    }
    handled.current = true;
    dropOtherLists(queryClient);
    returnToVocabulary(null);
    showToast(DELETED);
    router.replace(VOCABULARY_PATH);
  }, [queryClient, router]);
}

function useExampleRefresh(card: CardDetail, onDeleted: () => void) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState<string | null>(null);

  const put = (example: CardExample) =>
    queryClient.setQueryData<CardDetail>(cardKey(card.id), (current) =>
      current
        ? {
            ...current,
            examples: current.examples.map((one) =>
              one.position === example.position ? example : one,
            ),
          }
        : current,
    );

  const send = async (exampleId: string, operationId: string) => {
    setRefreshing(exampleId);
    try {
      put(await requestNewCardExample(queryClient, card.id, exampleId, operationId));
    } catch (error) {
      if (leavesPage(error)) {
        return;
      }
      if (hasErrorCode(error, 'NOT_FOUND')) {
        onDeleted();
      } else if (hasErrorCode(error, 'CONFLICT')) {
        showToast(CHANGED_ELSEWHERE);
        void queryClient.invalidateQueries({ queryKey: cardKey(card.id) });
      } else {
        const retry = offersRetry(error) ? () => void send(exampleId, operationId) : undefined;
        showToast(NEW_EXAMPLE_FAILED, { retry });
      }
    } finally {
      setRefreshing(null);
    }
  };

  const refresh = (exampleId: string) => {
    if (refreshing === null) {
      void send(exampleId, crypto.randomUUID());
    }
  };
  return { refreshing, refresh };
}

type CardShortcutContext = {
  card: CardDetail;
  shownIndex: number;
  setIndex: (index: number) => void;
  speech: Speech;
  refresh: (exampleId: string) => void;
  openSelection: () => void;
  bridge: LookupBridge | null;
};

function shouldIgnoreCardKey(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.repeat ||
    hasModifier(event) ||
    hasOpenOverlay() ||
    isTextEditableTarget(event.target)
  );
}

function stepCardExample(event: KeyboardEvent, ctx: CardShortcutContext): boolean {
  const delta = isPlainKey(event, 'ArrowLeft') ? -1 : isPlainKey(event, 'ArrowRight') ? 1 : null;
  if (delta === null || isRangeInput(event.target) || ctx.card.examples.length <= 1) {
    return false;
  }
  event.preventDefault();
  const next = ctx.shownIndex + delta;
  if (next >= 0 && next < ctx.card.examples.length) {
    ctx.setIndex(next);
    showToast(`Example ${next + 1} of ${ctx.card.examples.length}`);
  }
  return true;
}

function playCardAudio(
  event: KeyboardEvent,
  ctx: CardShortcutContext,
  example: CardExample | undefined,
): boolean {
  if (isPlainKey(event, 'p')) {
    event.preventDefault();
    if (ctx.speech.pending === null) {
      ctx.speech.play('word', { kind: 'card-word', cardId: ctx.card.id });
    }
    return true;
  }
  if (isPlainKey(event, 'e') && example) {
    event.preventDefault();
    if (ctx.speech.pending === null) {
      ctx.speech.play(`example:${example.id}`, {
        kind: 'card-example',
        cardId: ctx.card.id,
        exampleId: example.id,
      });
    }
    return true;
  }
  return false;
}

function handleCardContentKey(event: KeyboardEvent, ctx: CardShortcutContext): void {
  if (shouldIgnoreCardKey(event)) {
    return;
  }
  const example = ctx.card.examples[ctx.shownIndex];
  if (playCardAudio(event, ctx, example) || stepCardExample(event, ctx)) {
    return;
  }
  if (isPlainKey(event, 'r') && example) {
    event.preventDefault();
    ctx.refresh(example.id);
  } else if (isPlainKey(event, 'w') && example && ctx.bridge) {
    event.preventDefault();
    ctx.openSelection();
  }
}

function useCardContentShortcuts(ctx: CardShortcutContext): void {
  const { card, shownIndex, setIndex, speech, refresh, openSelection, bridge } = ctx;
  useEffect(() => {
    const current: CardShortcutContext = {
      card,
      shownIndex,
      setIndex,
      speech,
      refresh,
      openSelection,
      bridge,
    };
    const onKeyDown = (event: KeyboardEvent) => handleCardContentKey(event, current);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [card, shownIndex, setIndex, speech, refresh, openSelection, bridge]);
}

function CardContent({ card, onDeleted }: { card: CardDetail; onDeleted: () => void }) {
  const speech = useSpeech();
  const bridge = useLookupBridge();
  const selectWords = useRef<HTMLButtonElement>(null);
  const [index, setIndex] = useState(0);
  const { refreshing, refresh } = useExampleRefresh(card, onDeleted);
  const shownIndex = Math.min(index, Math.max(0, card.examples.length - 1));
  const example = card.examples[shownIndex];
  const gone = speech.failure?.code === 'NOT_FOUND';

  useEffect(() => {
    if (gone) {
      onDeleted();
    }
  }, [gone, onDeleted]);

  const openSelection = useCallback(() => {
    if (example && selectWords.current) {
      bridge?.openSelectionTool({
        anchor: selectWords.current,
        context: {
          kind: 'example',
          lookup: { kind: 'vocabulary-example', cardId: card.id, exampleId: example.id },
          text: example.text,
        },
      });
    }
  }, [bridge, card.id, example]);

  useCardContentShortcuts({ card, shownIndex, setIndex, speech, refresh, openSelection, bridge });

  return (
    <>
      <div className="border-b border-line px-3 py-[15px]">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="min-w-0 flex-[0_1_auto] truncate text-xl leading-[1.3] font-semibold">
            {card.lemma}
          </h1>
          <SpeechButton
            speech={speech}
            speechKey="word"
            locator={{ kind: 'card-word', cardId: card.id }}
            label="Play word"
            generatingLabel="Generating word audio"
            variant="flat"
          />
        </div>
        {gone ? null : <SpeechFailureRow speech={speech} />}
        <p className="mt-[3px] text-[11px] text-muted">{card.pos}</p>
        <p className="my-[11px] text-sm">{card.meaningZh}</p>
      </div>
      <div className="p-4">
        <ExampleCarousel
          examples={card.examples}
          index={shownIndex}
          onIndexChange={setIndex}
          onLookUp={(shown, range) =>
            bridge?.lookUp({
              context: { kind: 'vocabulary-example', cardId: card.id, exampleId: shown.id },
              contextText: shown.text,
              selection: range,
            })
          }
          controls={
            example ? (
              <>
                <button
                  ref={selectWords}
                  type="button"
                  className="inline-flex min-h-11 w-11 items-center justify-center disabled:opacity-45"
                  aria-label="Select words for lookup"
                  disabled={!bridge}
                  onClick={openSelection}
                >
                  <Icon name="text-cursor-input" />
                </button>
                <SpeechButton
                  speech={speech}
                  speechKey={`example:${example.id}`}
                  locator={{ kind: 'card-example', cardId: card.id, exampleId: example.id }}
                  label="Play example"
                  generatingLabel="Generating example audio"
                />
                <Button
                  shape="icon"
                  aria-label="Refresh this example"
                  aria-busy={refreshing === example.id || undefined}
                  onClick={() => refresh(example.id)}
                >
                  <Icon name="refresh-cw" spin={refreshing === example.id} />
                </Button>
              </>
            ) : null
          }
        />
        <ProgressGroups progress={card.progress} now={new Date()} />
      </div>
    </>
  );
}

export function CardDetailScreen({ cardId }: { cardId: string }) {
  const card = useCard(cardId);
  const close = useCloseTo(VOCABULARY_PATH);
  const wordDeleted = useWordDeleted();
  const missing = hasErrorCode(card.error, 'NOT_FOUND');

  const returnToList = useCallback(() => {
    returnToVocabulary(cardTitleSelector(cardId));
    close();
  }, [cardId, close]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldIgnoreCardKey(event) && isPlainKey(event, 'b')) {
        event.preventDefault();
        returnToList();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [returnToList]);

  useEffect(() => {
    if (missing) {
      wordDeleted();
    }
  }, [missing, wordDeleted]);

  let content = null;
  if (card.data) {
    content = <CardContent card={card.data} onDeleted={wordDeleted} />;
  } else if (card.isError && !missing) {
    content = (
      <div className="px-3.5 py-[25px]">
        <RetryStatus
          message={LOAD_FAILED}
          onRetry={offersRetry(card.error) ? () => void card.refetch() : undefined}
        />
      </div>
    );
  }

  return (
    <main className="px-3 py-[15px]">
      <div className="mb-1.5 flex min-h-11 items-center justify-end">
        <Button
          variant="flat"
          shape="icon"
          aria-label="Close word and return to Vocabulary"
          onClick={returnToList}
        >
          <Icon name="x" />
        </Button>
      </div>
      <div className="min-w-0 rounded-[5px] border border-line bg-surface">{content}</div>
    </main>
  );
}
