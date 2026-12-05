// Coordinates the lookup explanation stack and the sentence grammar card so both act as one
// non-modal bottom floating stack (.docs/design/screens.md, 焦点与键鼠操作, 句子语法分析) without
// the two features importing each other.
import { create } from 'zustand';

type FloatingStackState = {
  /** Number of lookup layers currently open; equals the nesting depth of an open grammar card. */
  lookupCount: number;
  /** Whether a sentence grammar card is currently open. */
  grammarOpen: boolean;
};

const useFloatingStackStore = create<FloatingStackState>(() => ({
  lookupCount: 0,
  grammarOpen: false,
}));

const closeLookupListeners = new Set<() => void>();
const closeGrammarListeners = new Set<() => void>();
const focusGrammarListeners = new Set<() => void>();
const handledDismissEvents = new WeakSet<Event>();

function addListener(set: Set<() => void>, listener: () => void): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function emit(set: Set<() => void>): void {
  for (const listener of [...set]) {
    listener();
  }
}

/** Updates how many lookup layers are currently open on top of the stack. */
export function setLookupCount(count: number): void {
  const next = Math.max(0, count);
  if (useFloatingStackStore.getState().lookupCount !== next) {
    useFloatingStackStore.setState({ lookupCount: next });
  }
}

/** Current count of open lookup layers. */
export function getLookupCount(): number {
  return useFloatingStackStore.getState().lookupCount;
}

/** Subscribes to the count of open lookup layers. */
export function useLookupCount(): number {
  return useFloatingStackStore((state) => state.lookupCount);
}

/** Updates whether a sentence grammar card is currently open. */
export function setGrammarOpen(open: boolean): void {
  if (useFloatingStackStore.getState().grammarOpen !== open) {
    useFloatingStackStore.setState({ grammarOpen: open });
  }
}

/** Whether a sentence grammar card is currently open. */
export function isGrammarOpen(): boolean {
  return useFloatingStackStore.getState().grammarOpen;
}

/** Closes every open lookup layer and selection helper (e.g. when opening grammar from text). */
export function closeLookupLayers(): void {
  emit(closeLookupListeners);
}

/** Listens for requests to close every lookup layer; returns an unsubscribe function. */
export function onCloseLookupLayers(listener: () => void): () => void {
  return addListener(closeLookupListeners, listener);
}

/** Closes any open sentence grammar card (e.g. when starting a root lookup from article text). */
export function closeGrammarCard(): void {
  emit(closeGrammarListeners);
}

/** Listens for requests to close the sentence grammar card; returns an unsubscribe function. */
export function onCloseGrammarCard(listener: () => void): () => void {
  return addListener(closeGrammarListeners, listener);
}

/** Returns non-modal focus to an exposed grammar card after the last stacked lookup closes. */
export function focusGrammarCard(): void {
  emit(focusGrammarListeners);
}

/** Listens for requests to focus the sentence grammar card; returns an unsubscribe function. */
export function onFocusGrammarCard(listener: () => void): () => void {
  return addListener(focusGrammarListeners, listener);
}

/** Marks a document Escape or outside-click event as already handled by the topmost layer. */
export function markFloatingDismissHandled(event: Event): void {
  handledDismissEvents.add(event);
}

/** Whether another floating layer already handled this Escape or outside-click event. */
export function isFloatingDismissHandled(event: Event): boolean {
  return handledDismissEvents.has(event);
}
