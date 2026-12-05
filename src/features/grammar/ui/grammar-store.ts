// State and actions for the sentence grammar card (.docs/design/screens.md, 句子语法分析).
// At most one sentence grammar card is open at a time. Opening from a sentence closes any open
// lookup layers; clicking the same sentence while already loading or ready avoids duplicate
// requests; switching sentences aborts and discards the prior request. Refreshing keeps the
// current result visible while spinning, reloads automatically on 409 CONFLICT, and offers Retry
// with the same operationId on retryable failures. A 404 on analysis or refresh closes the card,
// navigates back to Articles and shows the article-gone notice.
import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { leavesPage } from '../../../lib/api/access-handling.ts';
import { hasErrorCode, offersRetry } from '../../../lib/api/client.ts';
import { reportArticleGone } from '../../../lib/ui/article-gone.ts';
import {
  closeLookupLayers,
  focusGrammarCard,
  setGrammarOpen,
} from '../../../lib/ui/floating-stack.ts';
import type { GrammarRequest } from '../../../lib/ui/grammar-bridge.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import {
  fetchSentenceGrammar,
  refreshSentenceGrammar,
  type SentenceGrammarResult,
} from './grammar-api.ts';

export const ARTICLE_GONE = 'This article is no longer available.';
export const REFRESH_FAILED = "Couldn't refresh the analysis.";
export const ANALYSIS_UPDATED = 'This analysis was just updated.';

export type GrammarStatus = 'loading' | 'ready' | 'failed' | 'offline';

export type GrammarCardState = {
  key: number;
  articleId: string;
  sentenceIndex: number;
  sentenceText: string;
  status: GrammarStatus;
  /** Whether a failed/offline analysis offers a Retry button. */
  retryable: boolean;
  result: SentenceGrammarResult | null;
  refreshing: boolean;
  /** Sentence grammar button to restore focus to on keyboard close, when keyboard-opened. */
  returnFocusTo: HTMLElement | null;
};

export const useGrammarStore = create<{ card: GrammarCardState | null }>(() => ({ card: null }));

let queryClient: QueryClient | null = null;
let navigateToArticles: (() => void) | null = null;
let lastKey = 0;
let requestToken = 0;
let activeController: AbortController | null = null;

/** Connects the grammar store to the page's query client and article-gone navigation. */
export function connectGrammar(client: QueryClient, onArticleGone: () => void): () => void {
  queryClient = client;
  navigateToArticles = onArticleGone;
  return () => {
    if (queryClient === client) {
      queryClient = null;
    }
    if (navigateToArticles === onArticleGone) {
      navigateToArticles = null;
    }
  };
}

function isOfflineNow(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function cancelActiveRequest(): number {
  requestToken += 1;
  activeController?.abort();
  activeController = null;
  return requestToken;
}

function isStale(token: number, key: number, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    token !== requestToken ||
    useGrammarStore.getState().card?.key !== key
  );
}

function updateCard(key: number, patch: Partial<GrammarCardState>): void {
  useGrammarStore.setState((state) =>
    state.card?.key === key ? { card: { ...state.card, ...patch } } : state,
  );
}

function handleArticleGone(articleId: string): void {
  closeGrammar(false);
  if (reportArticleGone(articleId)) {
    return;
  }
  navigateToArticles?.();
  showToast(ARTICLE_GONE);
}

function handleLoadError(
  error: unknown,
  key: number,
  articleId: string,
  token: number,
  signal: AbortSignal,
): void {
  if (isStale(token, key, signal)) {
    return;
  }
  if (leavesPage(error)) {
    closeGrammar(false);
    return;
  }
  if (hasErrorCode(error, 'NOT_FOUND')) {
    handleArticleGone(articleId);
    return;
  }
  const offline = hasErrorCode(error, 'NO_RESPONSE') || isOfflineNow();
  updateCard(key, {
    status: offline ? 'offline' : 'failed',
    retryable: offline || offersRetry(error),
  });
}

async function loadGrammar(key: number, articleId: string, sentenceIndex: number): Promise<void> {
  const activeClient = queryClient;
  if (!activeClient) {
    return;
  }
  const token = cancelActiveRequest();
  if (isOfflineNow()) {
    updateCard(key, { status: 'offline', retryable: true, refreshing: false });
    return;
  }
  updateCard(key, { status: 'loading', retryable: false, refreshing: false });
  const controller = new AbortController();
  activeController = controller;
  try {
    const result = await fetchSentenceGrammar(
      activeClient,
      articleId,
      sentenceIndex,
      controller.signal,
    );
    if (!isStale(token, key, controller.signal)) {
      updateCard(key, { status: 'ready', result, retryable: false, refreshing: false });
    }
  } catch (error) {
    handleLoadError(error, key, articleId, token, controller.signal);
  }
}

async function reloadAfterConflict(
  key: number,
  articleId: string,
  sentenceIndex: number,
  token: number,
): Promise<void> {
  const activeClient = queryClient;
  if (!activeClient) {
    updateCard(key, { refreshing: false });
    return;
  }
  const controller = new AbortController();
  activeController = controller;
  try {
    const result = await fetchSentenceGrammar(
      activeClient,
      articleId,
      sentenceIndex,
      controller.signal,
    );
    if (!isStale(token, key, controller.signal)) {
      updateCard(key, { status: 'ready', result, refreshing: false });
      showToast(ANALYSIS_UPDATED);
    }
  } catch (error) {
    if (isStale(token, key, controller.signal)) {
      return;
    }
    if (leavesPage(error)) {
      closeGrammar(false);
      return;
    }
    if (hasErrorCode(error, 'NOT_FOUND')) {
      handleArticleGone(articleId);
      return;
    }
    updateCard(key, { refreshing: false });
    showToast(REFRESH_FAILED);
  }
}

function canRefreshCard(key: number, analysisId: string): boolean {
  const current = useGrammarStore.getState().card;
  return (
    current !== null &&
    current.key === key &&
    current.status === 'ready' &&
    current.result?.id === analysisId &&
    !current.refreshing
  );
}

async function sendRefresh(
  key: number,
  articleId: string,
  sentenceIndex: number,
  analysisId: string,
  operationId: string,
): Promise<void> {
  const activeClient = queryClient;
  if (!activeClient || !canRefreshCard(key, analysisId)) {
    return;
  }
  const retry = () => void sendRefresh(key, articleId, sentenceIndex, analysisId, operationId);
  if (isOfflineNow()) {
    showToast(REFRESH_FAILED, { retry });
    return;
  }
  const token = cancelActiveRequest();
  const controller = new AbortController();
  activeController = controller;
  updateCard(key, { refreshing: true });
  try {
    const updated = await refreshSentenceGrammar(
      activeClient,
      articleId,
      sentenceIndex,
      analysisId,
      operationId,
      controller.signal,
    );
    if (!isStale(token, key, controller.signal)) {
      updateCard(key, { result: updated, refreshing: false });
    }
  } catch (error) {
    handleRefreshError(error, {
      key,
      articleId,
      sentenceIndex,
      token,
      signal: controller.signal,
      retry,
    });
  }
}

type RefreshErrorContext = {
  key: number;
  articleId: string;
  sentenceIndex: number;
  token: number;
  signal: AbortSignal;
  retry: () => void;
};

function handleRefreshError(error: unknown, context: RefreshErrorContext): void {
  if (isStale(context.token, context.key, context.signal)) {
    return;
  }
  if (leavesPage(error)) {
    closeGrammar(false);
    return;
  }
  if (hasErrorCode(error, 'NOT_FOUND')) {
    handleArticleGone(context.articleId);
    return;
  }
  if (hasErrorCode(error, 'CONFLICT')) {
    void reloadAfterConflict(context.key, context.articleId, context.sentenceIndex, context.token);
    return;
  }
  updateCard(context.key, { refreshing: false });
  showToast(REFRESH_FAILED, { retry: offersRetry(error) ? context.retry : undefined });
}

/**
 * Opens the grammar card for a sentence, closing any open lookup layers. Re-clicking the same
 * sentence while already loading or ready avoids a duplicate request; switching sentences cancels
 * and discards any in-flight request for the previous sentence.
 */
export function openGrammar(request: GrammarRequest): void {
  closeLookupLayers();
  const current = useGrammarStore.getState().card;
  const sameSentence =
    current !== null &&
    current.articleId === request.articleId &&
    current.sentenceIndex === request.sentenceIndex;
  if (sameSentence) {
    if (request.keyboardOpened) {
      updateCard(current.key, { returnFocusTo: request.trigger ?? null });
      focusGrammarCard();
    }
    if (current.status !== 'loading' && current.status !== 'ready') {
      void loadGrammar(current.key, request.articleId, request.sentenceIndex);
    }
    return;
  }
  lastKey += 1;
  const key = lastKey;
  useGrammarStore.setState({
    card: {
      key,
      articleId: request.articleId,
      sentenceIndex: request.sentenceIndex,
      sentenceText: request.sentenceText,
      status: 'loading',
      retryable: false,
      result: null,
      refreshing: false,
      returnFocusTo: request.keyboardOpened ? (request.trigger ?? null) : null,
    },
  });
  setGrammarOpen(true);
  void loadGrammar(key, request.articleId, request.sentenceIndex);
}

/** Retries a failed or offline sentence grammar request. */
export function retryGrammar(): void {
  const current = useGrammarStore.getState().card;
  if (current && (current.status === 'failed' || current.status === 'offline')) {
    void loadGrammar(current.key, current.articleId, current.sentenceIndex);
  }
}

/** Refreshes the currently displayed grammar analysis with a fresh operationId. */
export function refreshGrammar(): void {
  const current = useGrammarStore.getState().card;
  if (current?.status === 'ready' && current.result && !current.refreshing) {
    void sendRefresh(
      current.key,
      current.articleId,
      current.sentenceIndex,
      current.result.id,
      crypto.randomUUID(),
    );
  }
}

/**
 * Closes the open grammar card and cancels any in-flight request. When `returnFocus` is true and
 * the card was opened from the keyboard, focus returns to the sentence's grammar button.
 */
export function closeGrammar(returnFocus = false): void {
  cancelActiveRequest();
  const current = useGrammarStore.getState().card;
  if (!current) {
    setGrammarOpen(false);
    return;
  }
  useGrammarStore.setState({ card: null });
  setGrammarOpen(false);
  if (returnFocus && current.returnFocusTo?.isConnected) {
    current.returnFocusTo.focus();
  }
}
