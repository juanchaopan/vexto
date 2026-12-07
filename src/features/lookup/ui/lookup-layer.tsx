'use client';

// One explanation (.docs/design/screens.md, 查词浮窗, screens 20–27 and 56): a card with the title
// row `Word explanation`, the Add word button and the close button, then
//   - while it loads: the selected text, grey placeholder bars and `Explaining…`;
//   - when it failed: the selected text and `Couldn't explain this.`, or `You're offline. Connect
//     to look up words.` when the request got no response, with Retry when another try can help;
//   - with the explanation: the lemma and Play word, the audio failure row, the part of speech,
//     the Chinese meaning and the examples with Select words, Play example and Refresh.
// Add word works only on a finished explanation and only when the vocabulary provides a saver;
// an explanation already saved as a card shows the check at once. A layer below the top one is
// shifted to the left and cannot be used. Whenever a layer becomes the top one (freshly opened or
// exposed after a nested layer closes), its container receives non-modal focus without an outer
// ring so Tab steps directly into the layer's controls, and single-key shortcuts (`p`, `e`, `r`,
// `s`, `w`) act on the top ready explanation while no popover or modal sits above it.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { ExampleCarousel } from '../../../lib/ui/example-carousel.tsx';
import { FloatingCard } from '../../../lib/ui/floating-card.tsx';
import { isFloatingDismissHandled } from '../../../lib/ui/floating-stack.ts';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasModifier,
  hasOpenModalOrPopover,
  isPlainKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import type { WordSaver } from '../../../lib/ui/lookup-bridge.ts';
import { RetryStatus } from '../../../lib/ui/retry-status.tsx';
import { useSpeech, type Speech } from '../../../lib/ui/speech-audio.ts';
import { SpeechButton, SpeechFailureRow } from '../../../lib/ui/speech-controls.tsx';
import type { LookupResult } from './lookup-api.ts';
import {
  closeTopLayer,
  lookUp,
  markSaved,
  refreshExample,
  retryLookup,
  showExample,
  type Layer,
} from './lookup-store.ts';
import { openSelectionTool } from './selection-tool.tsx';

const OFFLINE = "You're offline. Connect to look up words.";
const FAILED = "Couldn't explain this.";

const lemmaClass =
  'min-w-0 flex-[0_1_auto] truncate text-lg leading-[1.3] font-semibold whitespace-nowrap';

type AddWordButtonProps = {
  layer: Layer;
  saver: WordSaver | null;
  saving: boolean;
  onSave: () => void;
};

function AddWordButton({ layer, saver, saving, onSave }: AddWordButtonProps) {
  if (layer.result?.savedCardId) {
    return (
      <Button
        variant="flat"
        shape="icon"
        className="text-accent"
        aria-label="Saved to Vocabulary"
        aria-pressed="true"
      >
        <Icon name="check" />
      </Button>
    );
  }
  return (
    <Button
      variant="flat"
      shape="icon"
      aria-label="Add word"
      aria-busy={saving || undefined}
      disabled={layer.status !== 'ready' || !saver || saving}
      onClick={onSave}
    >
      <Icon name={saving ? 'loader-circle' : 'plus'} spin={saving} />
    </Button>
  );
}

function Loading({ title }: { title: string }) {
  return (
    <div aria-busy="true">
      <div className="flex min-w-0 items-center gap-2.5">
        <h2 className={lemmaClass}>{title}</h2>
      </div>
      {['28%', '70%', '92%', '64%'].map((width) => (
        <div
          key={width}
          className="my-2.5 h-3 rounded-[3px] bg-line opacity-70"
          style={{ width }}
        />
      ))}
      <p role="status" className="mt-1.5 flex items-center gap-2 text-xs text-muted">
        <Icon name="loader-circle" spin />
        Explaining…
      </p>
    </div>
  );
}

function Failure({ layer }: { layer: Layer }) {
  return (
    <div>
      <div className="flex min-w-0 items-center gap-2.5">
        <h2 className={lemmaClass}>{layer.title}</h2>
      </div>
      <RetryStatus
        className="mt-1.5"
        message={layer.status === 'offline' ? OFFLINE : FAILED}
        onRetry={layer.retryable ? () => retryLookup(layer.key) : undefined}
      />
    </div>
  );
}

type ExplanationProps = {
  layer: Layer;
  result: LookupResult;
  speech: Speech;
  selectWordsRef: RefObject<HTMLButtonElement | null>;
  onOpenSelection: () => void;
};

function Explanation({ layer, result, speech, selectWordsRef, onOpenSelection }: ExplanationProps) {
  const example = result.examples[layer.exampleIndex];
  const exampleLocator = example && {
    kind: 'lookup-example' as const,
    lookupId: result.id,
    exampleId: example.id,
  };
  return (
    <div>
      <div className="flex min-w-0 items-center gap-2.5">
        <h2 className={lemmaClass}>{result.lemma}</h2>
        <SpeechButton
          speech={speech}
          speechKey="word"
          locator={{ kind: 'lookup-word', lookupId: result.id }}
          label="Play word"
          generatingLabel="Generating word audio"
          variant="flat"
        />
      </div>
      <SpeechFailureRow speech={speech} />
      <p className="mt-[3px] text-[11px] text-muted">{result.pos}</p>
      <p className="my-[11px] text-sm">{result.meaningZh}</p>
      <ExampleCarousel
        examples={result.examples}
        index={layer.exampleIndex}
        onIndexChange={(index) => showExample(layer.key, index)}
        onLookUp={(shown, range) =>
          lookUp(
            {
              context: { kind: 'lookup-example', lookupId: result.id, exampleId: shown.id },
              contextText: shown.text,
              selection: range,
            },
            true,
          )
        }
        controls={
          example && exampleLocator ? (
            <>
              <button
                ref={selectWordsRef}
                type="button"
                className="inline-flex min-h-11 w-11 items-center justify-center"
                aria-label="Select words for lookup"
                onClick={onOpenSelection}
              >
                <Icon name="text-cursor-input" />
              </button>
              <SpeechButton
                speech={speech}
                speechKey={`example:${example.id}`}
                locator={exampleLocator}
                label="Play example"
                generatingLabel="Generating example audio"
              />
              <Button
                shape="icon"
                aria-label="Refresh this example"
                aria-busy={layer.refreshing === example.id || undefined}
                onClick={() => refreshExample(layer.key)}
              >
                <Icon name="refresh-cw" spin={layer.refreshing === example.id} />
              </Button>
            </>
          ) : null
        }
      />
    </div>
  );
}

type LookupShortcutContext = {
  layer: Layer;
  result: LookupResult;
  speech: Speech;
  canSave: boolean;
  onSave: () => void;
  onOpenSelection: () => void;
};

function shouldIgnoreLayerKey(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.repeat ||
    hasModifier(event) ||
    isFloatingDismissHandled(event) ||
    hasOpenModalOrPopover() ||
    isTextEditableTarget(event.target)
  );
}

function playWordOrExample(
  event: KeyboardEvent,
  ctx: LookupShortcutContext,
  example: LookupResult['examples'][number] | undefined,
): boolean {
  const { result, speech } = ctx;
  if (isPlainKey(event, 'p')) {
    event.preventDefault();
    if (speech.pending === null) {
      speech.play('word', { kind: 'lookup-word', lookupId: result.id });
    }
    return true;
  }
  if (isPlainKey(event, 'e') && example) {
    event.preventDefault();
    if (speech.pending === null) {
      speech.play(`example:${example.id}`, {
        kind: 'lookup-example',
        lookupId: result.id,
        exampleId: example.id,
      });
    }
    return true;
  }
  return false;
}

function handleLookupLayerKey(event: KeyboardEvent, ctx: LookupShortcutContext): void {
  if (shouldIgnoreLayerKey(event)) {
    return;
  }
  const example = ctx.result.examples[ctx.layer.exampleIndex];
  if (playWordOrExample(event, ctx, example)) {
    return;
  }
  if (isPlainKey(event, 'r') && example) {
    event.preventDefault();
    refreshExample(ctx.layer.key);
  } else if (isPlainKey(event, 's') && ctx.canSave) {
    event.preventDefault();
    ctx.onSave();
  } else if (isPlainKey(event, 'w') && example) {
    event.preventDefault();
    ctx.onOpenSelection();
  }
}

function useLookupLayerShortcuts(
  active: boolean,
  layer: Layer,
  speech: Speech,
  canSave: boolean,
  onSave: () => void,
  onOpenSelection: () => void,
): void {
  const result = layer.status === 'ready' ? layer.result : null;
  useEffect(() => {
    if (!active || !result) {
      return;
    }
    const ctx: LookupShortcutContext = { layer, result, speech, canSave, onSave, onOpenSelection };
    const onKeyDown = (event: KeyboardEvent) => handleLookupLayerKey(event, ctx);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [active, layer, result, speech, canSave, onSave, onOpenSelection]);
}

function Body({
  layer,
  speech,
  selectWordsRef,
  onOpenSelection,
}: {
  layer: Layer;
  speech: Speech;
  selectWordsRef: RefObject<HTMLButtonElement | null>;
  onOpenSelection: () => void;
}) {
  if (layer.status === 'ready' && layer.result) {
    return (
      <Explanation
        layer={layer}
        result={layer.result}
        speech={speech}
        selectWordsRef={selectWordsRef}
        onOpenSelection={onOpenSelection}
      />
    );
  }
  if (layer.status === 'loading') {
    return <Loading title={layer.title} />;
  }
  return <Failure layer={layer} />;
}

export type LookupLayerProps = {
  layer: Layer;
  /** 0 for the top layer, 1 for the one below it and so on. */
  depth: number;
  /** The layer's place from the bottom of the stack. */
  order: number;
  saver: WordSaver | null;
};

export function LookupLayer({ layer, depth, order, saver }: LookupLayerProps) {
  const speech = useSpeech();
  const [saving, setSaving] = useState(false);
  const selectWordsRef = useRef<HTMLButtonElement>(null);
  const result = layer.status === 'ready' ? layer.result : null;
  const example = result?.examples[layer.exampleIndex];
  const canSave = result !== null && !result.savedCardId && saver !== null && !saving;

  const save = useCallback(() => {
    if (!result || !saver || saving || result.savedCardId) {
      return;
    }
    setSaving(true);
    saver(result)
      .then((cardId) => {
        if (cardId) {
          markSaved(result.id, cardId);
        }
      })
      .catch(() => undefined)
      .finally(() => setSaving(false));
  }, [result, saver, saving]);

  const openSelection = useCallback(() => {
    if (result && example && selectWordsRef.current) {
      openSelectionTool({
        anchor: selectWordsRef.current,
        context: {
          kind: 'example',
          lookup: { kind: 'lookup-example', lookupId: result.id, exampleId: example.id },
          text: example.text,
        },
      });
    }
  }, [result, example]);

  useLookupLayerShortcuts(depth === 0, layer, speech, canSave, save, openSelection);

  return (
    <FloatingCard
      layerKind="lookup"
      label={`Explanation of ${layer.result?.lemma ?? layer.title}`}
      title="Word explanation"
      actions={<AddWordButton layer={layer} saver={saver} saving={saving} onSave={save} />}
      closeLabel="Close this explanation"
      onClose={() => closeTopLayer(true)}
      depth={depth}
      order={order}
    >
      <Body
        layer={layer}
        speech={speech}
        selectWordsRef={selectWordsRef}
        onOpenSelection={openSelection}
      />
    </FloatingCard>
  );
}
