// Where a request to analyze a sentence's grammar goes (.docs/design/screens.md, 句子语法分析).
// The reader hands a sentence here without importing the grammar feature; GrammarHost provides
// the bridge that opens the analysis card. Without a bridge nothing happens.
import { useSyncExternalStore } from 'react';

export type GrammarRequest = {
  articleId: string;
  sentenceIndex: number;
  sentenceText: string;
  /** The sentence grammar button that opened the card, for keyboard focus restoration. */
  trigger?: HTMLElement | null;
  /** True when opened from the keyboard (e.g. Enter/Space), false for mouse or touch. */
  keyboardOpened?: boolean;
};

export type GrammarBridge = {
  openGrammar(request: GrammarRequest): void;
};

let bridge: GrammarBridge | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Makes `next` the bridge sentence grammar requests go through; returns a cleanup. */
export function provideGrammar(next: GrammarBridge): () => void {
  bridge = next;
  notify();
  return () => {
    if (bridge === next) {
      bridge = null;
      notify();
    }
  };
}

/** The current grammar bridge, or null while none is provided. */
export function currentGrammar(): GrammarBridge | null {
  return bridge;
}

/** The current grammar bridge, followed as it is provided and taken away. */
export function useGrammarBridge(): GrammarBridge | null {
  return useSyncExternalStore(subscribe, currentGrammar, () => null);
}
