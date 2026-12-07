'use client';

// The sentence grammar card (.docs/design/screens.md, 句子语法分析, screens 82–90): a floating
// card titled `Sentence grammar` with Refresh and Close buttons. Shows:
//   - while loading: plain sentence, five grey placeholder bars and `Analyzing…`;
//   - on failure/offline: plain sentence and RetryStatus;
//   - when ready: `Sentence` (chunks separated by `|`, main predicate verbs bold accent blue),
//     `Structure` (hairline-connected syntax tree with role chips, English spans and optional
//     Chinese notes), and `Translation`.
// Tapping any English word or drag-selecting inside `Sentence` or any tree node opens a nested
// lookup popover above this card without adding a `Select words` button. While this card is the
// topmost floating layer with no popover or modal above it, `r` refreshes the analysis (when
// ready) and `w` opens the Select words helper anchored to the card header for nested lookup.
import { useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { FloatingCard } from '../../../lib/ui/floating-card.tsx';
import { getLookupCount, isFloatingDismissHandled } from '../../../lib/ui/floating-stack.ts';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  hasModifier,
  hasOpenModalOrPopover,
  isPlainKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { useLookupBridge, type LookupBridge } from '../../../lib/ui/lookup-bridge.ts';
import { RetryStatus } from '../../../lib/ui/retry-status.tsx';
import { renderTappableWords } from '../../../lib/ui/tappable-words.tsx';
import { offsetIn, useTextSelectionRelease } from '../../../lib/ui/text-selection.ts';
import type { GrammarRange, GrammarTreeNode } from '../domain/grammar.ts';
import type { SentenceGrammarResult } from './grammar-api.ts';
import {
  closeGrammar,
  refreshGrammar,
  retryGrammar,
  type GrammarCardState,
} from './grammar-store.ts';

const OFFLINE = "You're offline. Connect to analyze sentences.";
const FAILED = "Couldn't analyze this sentence.";
const SKELETON_WIDTHS = ['34%', '82%', '66%', '90%', '58%'];

type StyledSegment = { start: number; end: number; mainVerb: boolean };

function splitChunkByMainVerbs(
  chunkStart: number,
  chunkEnd: number,
  mainVerbs: readonly GrammarRange[],
): StyledSegment[] {
  const segments: StyledSegment[] = [];
  let cursor = chunkStart;
  for (const [verbStart, verbEnd] of mainVerbs) {
    const start = Math.max(chunkStart, verbStart);
    const end = Math.min(chunkEnd, verbEnd);
    if (start >= end) {
      continue;
    }
    if (start > cursor) {
      segments.push({ start: cursor, end: start, mainVerb: false });
    }
    segments.push({ start, end, mainVerb: true });
    cursor = end;
  }
  if (cursor < chunkEnd) {
    segments.push({ start: cursor, end: chunkEnd, mainVerb: false });
  }
  return segments;
}

type SpanPoint = { group: string; offset: number };

function spanPointOf(node: Node, offset: number): SpanPoint | null {
  const element = node instanceof Element ? node : node.parentElement;
  if (!element || element.closest('[data-chunk-bar]')) {
    return null;
  }
  const span = element.closest<HTMLElement>('[data-span-start]');
  const groupEl = element.closest<HTMLElement>('[data-grammar-group]');
  if (!span || !groupEl?.dataset.grammarGroup) {
    return null;
  }
  return {
    group: groupEl.dataset.grammarGroup,
    offset: Number(span.dataset.spanStart) + offsetIn(span, node, offset),
  };
}

function trimmedSentenceRange(
  sentenceText: string,
  startOffset: number,
  endOffset: number,
): { start: number; end: number } | null {
  let start = Math.min(startOffset, endOffset);
  let end = Math.max(startOffset, endOffset);
  while (start < end && /\s/.test(sentenceText[start])) {
    start += 1;
  }
  while (end > start && /\s/.test(sentenceText[end - 1])) {
    end -= 1;
  }
  return start < end ? { start, end } : null;
}

function lookUpNested(
  bridge: LookupBridge,
  card: GrammarCardState,
  start: number,
  end: number,
): void {
  bridge.lookUp(
    {
      context: {
        kind: 'article',
        articleId: card.articleId,
        firstSentence: card.sentenceIndex,
        lastSentence: card.sentenceIndex,
      },
      contextText: card.sentenceText,
      selection: { start, end },
    },
    true,
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-[11px] font-medium text-muted">{label}</h3>
      {children}
    </section>
  );
}

function PlainSentence({ text }: { text: string }) {
  return (
    <Section label="Sentence">
      <p
        data-lookup-text
        data-grammar-group="sentence"
        className="text-[15px] leading-[1.8] [overflow-wrap:normal] select-text"
      >
        <span data-span-start={0}>{renderTappableWords(text)}</span>
      </p>
    </Section>
  );
}

function ChunkedSentence({
  sentenceText,
  result,
}: {
  sentenceText: string;
  result: SentenceGrammarResult;
}) {
  return (
    <Section label="Sentence">
      <p
        data-lookup-text
        data-grammar-group="sentence"
        className="text-[15px] leading-[1.8] [overflow-wrap:normal] select-text"
      >
        {result.chunks.map(([chunkStart, chunkEnd], chunkIndex) => (
          <span key={`${chunkStart}-${chunkEnd}`}>
            {chunkIndex > 0 ? (
              <span data-chunk-bar aria-hidden="true" className="text-muted select-none">
                {' | '}
              </span>
            ) : null}
            <span data-span-start={chunkStart}>
              {splitChunkByMainVerbs(chunkStart, chunkEnd, result.mainVerbs).map((segment) => {
                const words = renderTappableWords(
                  sentenceText.slice(segment.start, segment.end),
                  segment.start,
                );
                return segment.mainVerb ? (
                  <span key={segment.start} className="font-bold text-accent">
                    {words}
                  </span>
                ) : (
                  <span key={segment.start}>{words}</span>
                );
              })}
            </span>
          </span>
        ))}
      </p>
    </Section>
  );
}

function TreeBranch({
  nodes,
  sentenceText,
  prefix,
}: {
  nodes: readonly GrammarTreeNode[];
  sentenceText: string;
  prefix: string;
}) {
  return nodes.map((node, index) => {
    const nodeId = `${prefix}-${index}`;
    return (
      <li key={`${nodeId}-${node.start}-${node.end}`}>
        <div className="text-sm leading-[1.6] [overflow-wrap:normal]">
          <span className="mr-1.5 inline-block rounded-[3px] border border-line bg-page px-[5px] align-[1px] text-[11px] leading-[18px] whitespace-nowrap text-ink select-none">
            {node.role}
          </span>
          <span
            data-lookup-text
            data-grammar-group={nodeId}
            data-span-start={node.start}
            className="select-text"
          >
            {renderTappableWords(sentenceText.slice(node.start, node.end), node.start)}
          </span>
        </div>
        {node.noteZh ? <div className="text-xs leading-[1.5] text-muted">{node.noteZh}</div> : null}
        {node.children.length > 0 ? (
          <ul>
            <TreeBranch nodes={node.children} sentenceText={sentenceText} prefix={nodeId} />
          </ul>
        ) : null}
      </li>
    );
  });
}

function GrammarBody({ card }: { card: GrammarCardState }) {
  if (card.status === 'ready' && card.result) {
    return (
      <div className="space-y-3.5">
        <ChunkedSentence sentenceText={card.sentenceText} result={card.result} />
        <Section label="Structure">
          <ul className="grammar-tree">
            <TreeBranch nodes={card.result.tree} sentenceText={card.sentenceText} prefix="node" />
          </ul>
        </Section>
        <Section label="Translation">
          <p className="text-sm leading-[1.7]">{card.result.translationZh}</p>
        </Section>
      </div>
    );
  }
  if (card.status === 'loading') {
    return (
      <div>
        <PlainSentence text={card.sentenceText} />
        {SKELETON_WIDTHS.map((width) => (
          <div
            key={width}
            className="my-2.5 h-3 rounded-[3px] bg-line opacity-70"
            style={{ width }}
          />
        ))}
        <p role="status" className="mt-1.5 flex items-center gap-2 text-xs text-muted">
          <Icon name="loader-circle" spin />
          Analyzing…
        </p>
      </div>
    );
  }
  return (
    <div>
      <PlainSentence text={card.sentenceText} />
      <RetryStatus
        className="mt-1.5"
        message={card.status === 'offline' ? OFFLINE : FAILED}
        onRetry={card.retryable ? () => retryGrammar() : undefined}
      />
    </div>
  );
}

export type GrammarLayerProps = {
  card: GrammarCardState;
  /** Number of lookup layers stacked above this card (0 when active on top). */
  depth: number;
  sectionRef: RefObject<HTMLElement | null>;
};

function shouldIgnoreGrammarKey(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    event.repeat ||
    hasModifier(event) ||
    isFloatingDismissHandled(event) ||
    getLookupCount() > 0 ||
    hasOpenModalOrPopover() ||
    isTextEditableTarget(event.target)
  );
}

function useGrammarShortcuts(
  active: boolean,
  card: GrammarCardState,
  lookupBridge: LookupBridge | null,
  selectionAnchorRef: RefObject<HTMLSpanElement | null>,
  sectionRef: RefObject<HTMLElement | null>,
): void {
  const canRefresh = card.status === 'ready' && !card.refreshing;

  useEffect(() => {
    if (!active) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreGrammarKey(event)) {
        return;
      }
      if (isPlainKey(event, 'r') && canRefresh) {
        event.preventDefault();
        refreshGrammar();
      } else if (isPlainKey(event, 'w') && lookupBridge && selectionAnchorRef.current) {
        event.preventDefault();
        lookupBridge.openSelectionTool({
          anchor: selectionAnchorRef.current,
          nested: true,
          returnFocusTo: sectionRef.current,
          context: {
            kind: 'article',
            articleId: card.articleId,
            sentences: [{ index: card.sentenceIndex, paragraphIndex: 0, text: card.sentenceText }],
          },
        });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [active, canRefresh, card, lookupBridge, selectionAnchorRef, sectionRef]);
}

export function GrammarLayer({ card, depth, sectionRef }: GrammarLayerProps) {
  const bodyRoot = useRef<HTMLDivElement>(null);
  const selectionAnchorRef = useRef<HTMLSpanElement>(null);
  const lookupBridge = useLookupBridge();

  useGrammarShortcuts(depth === 0, card, lookupBridge, selectionAnchorRef, sectionRef);

  useTextSelectionRelease(
    bodyRoot,
    lookupBridge
      ? (range) => {
          const start = spanPointOf(range.startContainer, range.startOffset);
          const end = spanPointOf(range.endContainer, range.endOffset);
          if (!start || !end || start.group !== end.group) {
            return;
          }
          const trimmed = trimmedSentenceRange(card.sentenceText, start.offset, end.offset);
          if (trimmed) {
            lookUpNested(lookupBridge, card, trimmed.start, trimmed.end);
          }
        }
      : undefined,
  );

  const onTapWord = (event: MouseEvent<HTMLDivElement>) => {
    const word = (event.target as Element).closest<HTMLElement>('[data-word-start]');
    if (!lookupBridge || !word || !window.getSelection()?.isCollapsed) {
      return;
    }
    lookUpNested(lookupBridge, card, Number(word.dataset.wordStart), Number(word.dataset.wordEnd));
  };

  const refreshDisabled = card.status !== 'ready' || card.refreshing;

  return (
    <FloatingCard
      layerKind="grammar"
      label={`Grammar of sentence ${card.sentenceIndex + 1}`}
      title="Sentence grammar"
      actions={
        <span className="relative inline-flex">
          <span
            ref={selectionAnchorRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-0"
          />
          <Button
            variant="flat"
            shape="icon"
            aria-label="Refresh this analysis"
            aria-busy={card.refreshing || undefined}
            disabled={refreshDisabled}
            onClick={() => refreshGrammar()}
          >
            <Icon name={card.refreshing ? 'loader-circle' : 'refresh-cw'} spin={card.refreshing} />
          </Button>
        </span>
      }
      closeLabel="Close this analysis"
      onClose={(keyboard) => closeGrammar(keyboard)}
      depth={depth}
      order={0}
      bodyBusy={card.status === 'loading'}
      sectionRef={sectionRef}
    >
      <div ref={bodyRoot} onClick={onTapWord}>
        <GrammarBody card={card} />
      </div>
    </FloatingCard>
  );
}
