// The explanations on screen (.docs/design/screens.md, 查词 and 焦点与键鼠操作): a stack of
// layers, the top one usable and the ones below shifted aside. A lookup made from a screen's text
// replaces the stack; one made inside an explanation's example opens a layer on top. The stack
// also remembers the trigger that opened it (such as the Select words button) so closing the last
// layer via Escape or Close can return focus there, while tapping text or clicking outside leaves
// focus alone. Before anything is asked, the selection grows to whole words and is checked against
// the limit: a longer one only says `Select up to 8 words.` and opens nothing.
//
// A layer appears at once while its explanation loads, then shows it, or the failure: offline
// when the request got no response, otherwise `Couldn't explain this.`; Retry sends the same
// operationId again. Asking for an explanation or a new example is a write of the page's query
// client, so an access error is answered by the rule every write shares, and a failure the page
// changes for closes the layer or leaves the example without a notice. Nothing is fetched again
// on its own: refocusing the page or coming back online never calls the AI (.docs/design/rules.md,
// 缓存).
import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { leavesPage } from '../../../lib/api/access-handling.ts';
import { hasErrorCode, offersRetry } from '../../../lib/api/client.ts';
import {
  closeGrammarCard,
  focusGrammarCard,
  isGrammarOpen,
  setLookupCount,
} from '../../../lib/ui/floating-stack.ts';
import type { LookupContext, LookupTarget } from '../../../lib/ui/lookup-bridge.ts';
import { CHANGED_ELSEWHERE, NEW_EXAMPLE_FAILED } from '../../../lib/ui/messages.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import {
  isRangeOf,
  selectionExtent,
  selectionProblem,
  type TextRange,
} from '../domain/selection.ts';
import {
  requestLookup,
  requestNewExample,
  type LookupExample,
  type LookupResult,
} from './lookup-api.ts';

export const TOO_LONG = 'Select up to 8 words.';
export const HIDDEN_WORD = 'Select words on one side of the blank.';

export type LayerStatus = 'loading' | 'ready' | 'failed' | 'offline';

export type Layer = {
  key: number;
  context: LookupContext;
  selection: TextRange;
  /** The selected text, the title while the explanation loads or after it failed. */
  title: string;
  operationId: string;
  status: LayerStatus;
  /** Whether a failure offers Retry. */
  retryable: boolean;
  result: LookupResult | null;
  exampleIndex: number;
  /** The example being replaced, or null. */
  refreshing: string | null;
};

export type LookUpOptions = {
  /** Element to return focus to when the root stack closes via Escape or its close button. */
  returnFocusTo?: HTMLElement | null;
};

export const useLookupStore = create<{ layers: Layer[]; returnFocusTo: HTMLElement | null }>(
  () => ({ layers: [], returnFocusTo: null }),
);

let queryClient: QueryClient | null = null;
let lastKey = 0;

/** Connects the lookups to the page's query client; the returned function disconnects them. */
export function connectLookups(client: QueryClient): () => void {
  queryClient = client;
  return () => {
    if (queryClient === client) {
      queryClient = null;
    }
  };
}

function changeLayer(key: number, change: (layer: Layer) => Partial<Layer>) {
  useLookupStore.setState((state) => ({
    layers: state.layers.map((layer) =>
      layer.key === key ? { ...layer, ...change(layer) } : layer,
    ),
  }));
}

function finishEmptyStack(returnFocus: boolean, returnFocusTo: HTMLElement | null) {
  useLookupStore.setState({ layers: [], returnFocusTo: null });
  setLookupCount(0);
  if (!returnFocus) {
    return;
  }
  if (returnFocusTo?.isConnected) {
    returnFocusTo.focus();
  } else if (isGrammarOpen()) {
    focusGrammarCard();
  }
}

function removeLayer(key: number) {
  const { layers, returnFocusTo } = useLookupStore.getState();
  const remaining = layers.filter((layer) => layer.key !== key);
  if (remaining.length === layers.length) {
    return;
  }
  if (remaining.length > 0) {
    useLookupStore.setState({ layers: remaining });
    setLookupCount(remaining.length);
    return;
  }
  finishEmptyStack(true, returnFocusTo);
}

function client(): QueryClient {
  if (!queryClient) {
    throw new Error('Lookups are not connected to a query client.');
  }
  return queryClient;
}

async function fetchExplanation(layer: Layer) {
  changeLayer(layer.key, () => ({ status: 'loading' }));
  try {
    const result = await requestLookup(client(), layer.context, layer.selection, layer.operationId);
    changeLayer(layer.key, (current) => ({
      status: 'ready',
      result,
      exampleIndex: Math.min(current.exampleIndex, Math.max(0, result.examples.length - 1)),
    }));
  } catch (error) {
    if (leavesPage(error)) {
      removeLayer(layer.key);
      return;
    }
    if (hasErrorCode(error, 'INVALID_INPUT', 'HIDDEN_RANGE')) {
      removeLayer(layer.key);
      showToast(hasErrorCode(error, 'HIDDEN_RANGE') ? HIDDEN_WORD : TOO_LONG);
      return;
    }
    changeLayer(layer.key, () => ({
      status: hasErrorCode(error, 'NO_RESPONSE') ? 'offline' : 'failed',
      retryable: offersRetry(error),
    }));
  }
}

/**
 * Explains the target: in a layer on top of the explanation it was chosen in when `nested`,
 * otherwise in place of every explanation on screen. Opening a new root stack records
 * `options.returnFocusTo`; opening a nested layer preserves the root stack's return target.
 * Returns whether a layer was opened (false when the selection is invalid or too long).
 */
export function lookUp(target: LookupTarget, nested = false, options?: LookUpOptions): boolean {
  if (!isRangeOf(target.contextText, target.selection)) {
    return false;
  }
  const extent = selectionExtent(target.contextText, target.selection);
  if (!extent) {
    return false;
  }
  const title = target.contextText.slice(extent.start, extent.end);
  const problem = selectionProblem(title);
  if (problem === 'too-long') {
    showToast(TOO_LONG);
    return false;
  }
  if (problem) {
    return false;
  }
  lastKey += 1;
  const layer: Layer = {
    key: lastKey,
    context: target.context,
    selection: extent,
    title,
    operationId: crypto.randomUUID(),
    status: 'loading',
    retryable: false,
    result: null,
    exampleIndex: 0,
    refreshing: null,
  };
  if (!nested) {
    closeGrammarCard();
  }
  useLookupStore.setState((state) => {
    const keepStack = nested && (state.layers.length > 0 || isGrammarOpen());
    return {
      layers: keepStack ? [...state.layers, layer] : [layer],
      returnFocusTo: keepStack ? state.returnFocusTo : (options?.returnFocusTo ?? null),
    };
  });
  setLookupCount(useLookupStore.getState().layers.length);
  void fetchExplanation(layer);
  return true;
}

function layerOf(key: number): Layer | undefined {
  return useLookupStore.getState().layers.find((layer) => layer.key === key);
}

/** Sends a failed explanation's request again, with the same operationId. */
export function retryLookup(key: number): void {
  const layer = layerOf(key);
  if (layer) {
    void fetchExplanation(layer);
  }
}

/**
 * Closes the top explanation, giving the one below back its use. When the last layer closes and
 * `returnFocus` is true, focus returns to the stack's trigger if it is still connected.
 */
export function closeTopLayer(returnFocus = true): void {
  const { layers, returnFocusTo } = useLookupStore.getState();
  if (layers.length === 0) {
    return;
  }
  const remaining = layers.slice(0, -1);
  if (remaining.length > 0) {
    useLookupStore.setState({ layers: remaining });
    setLookupCount(remaining.length);
    return;
  }
  finishEmptyStack(returnFocus, returnFocusTo);
}

/** Closes every explanation, as leaving the screen does. */
export function closeAllLayers(): void {
  useLookupStore.setState({ layers: [], returnFocusTo: null });
  setLookupCount(0);
}

export function showExample(key: number, index: number): void {
  changeLayer(key, () => ({ exampleIndex: index }));
}

/** Records that the explanation of this lookup, in every layer showing it, is saved as this card. */
export function markSaved(lookupId: string, cardId: string): void {
  useLookupStore.setState((state) => ({
    layers: state.layers.map((layer) =>
      layer.result?.id === lookupId
        ? { ...layer, result: { ...layer.result, savedCardId: cardId } }
        : layer,
    ),
  }));
}

function putExample(key: number, example: LookupExample) {
  changeLayer(key, (layer) => ({
    refreshing: null,
    result: layer.result && {
      ...layer.result,
      examples: layer.result.examples.map((current) =>
        current.position === example.position ? example : current,
      ),
    },
  }));
}

/** Asks for the explanation again under a new operationId, as after another device changed it. */
function reloadExplanation(key: number) {
  const layer = layerOf(key);
  if (layer) {
    const reloaded = { ...layer, operationId: crypto.randomUUID() };
    changeLayer(key, () => ({ operationId: reloaded.operationId }));
    void fetchExplanation(reloaded);
  }
}

async function sendRefresh(key: number, lookupId: string, exampleId: string, operationId: string) {
  changeLayer(key, () => ({ refreshing: exampleId }));
  try {
    putExample(key, await requestNewExample(client(), lookupId, exampleId, operationId));
  } catch (error) {
    changeLayer(key, () => ({ refreshing: null }));
    if (leavesPage(error)) {
      return;
    }
    if (hasErrorCode(error, 'CONFLICT')) {
      showToast(CHANGED_ELSEWHERE);
      reloadExplanation(key);
      return;
    }
    const retry = offersRetry(error)
      ? () => void sendRefresh(key, lookupId, exampleId, operationId)
      : undefined;
    showToast(NEW_EXAMPLE_FAILED, { retry });
  }
}

/** Replaces the shown example of the layer's explanation with a new one. */
export function refreshExample(key: number): void {
  const layer = layerOf(key);
  const example = layer?.result?.examples[layer.exampleIndex];
  if (layer?.result && example && layer.refreshing === null) {
    void sendRefresh(key, layer.result.id, example.id, crypto.randomUUID());
  }
}
