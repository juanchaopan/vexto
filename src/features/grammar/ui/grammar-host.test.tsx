// The sentence grammar card (.docs/design/screens.md, 句子语法分析, screens 82–90) against
// stand-ins for the grammar and lookup endpoints: loading, ready with chunks/main verbs/tree/
// translation, height cap and scroll chrome, failed and offline with Retry, refresh spinner/
// failure/409 conflict/404 gone, in-flight deduplication and stale-response discarding, nested
// word lookup stacking above the grammar card, Escape and outside-click layering, and keyboard
// focus restoration.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createAccessHandledClient } from '../../../lib/api/access-handling.ts';
import { provideArticleGone } from '../../../lib/ui/article-gone.ts';
import { isGrammarOpen } from '../../../lib/ui/floating-stack.ts';
import { currentGrammar, type GrammarRequest } from '../../../lib/ui/grammar-bridge.ts';
import { currentLookup } from '../../../lib/ui/lookup-bridge.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import { dragSelectWords } from '../../../lib/ui/testing.ts';
import { dismissToast, ToastViewport } from '../../../lib/ui/toast.tsx';
import { LookupHost } from '../../lookup/ui/lookup-host.tsx';
import { closeAllLayers } from '../../lookup/ui/lookup-store.ts';
import type { GrammarTreeNode } from '../domain/grammar.ts';
import { GrammarHost } from './grammar-host.tsx';
import { closeGrammar, useGrammarStore } from './grammar-store.ts';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/articles/article-1',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');

type Sent = { method: string; path: string; body: Record<string, unknown> | undefined };
const sent: Sent[] = [];

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorBody(code: string, retryable = false) {
  return { error: { code, message: 'Test failure.', retryable, requestId: 'req_test' } };
}

const SENTENCE = 'Engineers tested resilient shields that protect crews on the Moon.';
const SECOND_SENTENCE = 'Dust clings to every surface.';

function grammarResult(overrides: Record<string, unknown> = {}) {
  return {
    id: 'analysis-1',
    chunks: [
      [0, 34],
      [35, 66],
    ],
    mainVerbs: [[10, 16]],
    tree: [
      { role: '主语', start: 0, end: 9, noteZh: null, children: [] },
      { role: '谓语动词', start: 10, end: 16, noteZh: '过去时主干动词', children: [] },
      {
        role: '宾语',
        start: 17,
        end: 34,
        noteZh: null,
        children: [
          {
            role: '定语从句',
            start: 35,
            end: 65,
            noteZh: '修饰 shields',
            children: [{ role: '介词短语', start: 54, end: 65, noteZh: '地点状语', children: [] }],
          },
        ],
      },
    ],
    translationZh: '工程师们测试了保护月球宇航员的耐用防护罩。',
    ...overrides,
  };
}

function lookupResult(overrides: Record<string, unknown> = {}) {
  return {
    id: 'lookup-1',
    selectedText: 'resilient',
    lemma: 'resilient',
    pos: 'adjective',
    meaningZh: '耐用的；有韧性的',
    examples: [
      {
        id: 'example-1',
        position: 0,
        text: 'Resilient shields last through harsh dust storms.',
        targetRanges: [[0, 9]],
      },
    ],
    savedCardId: null,
    ...overrides,
  };
}

type Handler = (
  body: Record<string, unknown> | undefined,
  signal?: AbortSignal | null,
) => Response | Promise<Response>;

let handlers: Record<string, Handler>;

function answer(key: string, handler: Handler) {
  handlers[key] = handler;
}

function deferred() {
  let settle: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

function resolveHandler(path: string): Handler {
  if (handlers[path]) {
    return handlers[path];
  }
  if (path.endsWith('/refresh') && handlers.refresh) {
    return handlers.refresh;
  }
  if (path.endsWith('/grammar') && handlers.grammar) {
    return handlers.grammar;
  }
  return () => json(500, errorBody('INTERNAL', true));
}

beforeEach(() => {
  sent.length = 0;
  router.push.mockReset();
  router.replace.mockReset();
  router.back.mockReset();
  handlers = {
    grammar: () => json(201, { data: grammarResult() }),
    refresh: () =>
      json(200, {
        data: grammarResult({
          id: 'analysis-2',
          translationZh: '工程师们对能够保护月球乘员的耐用护盾进行了测试。',
        }),
      }),
    '/api/lookups': () => json(201, { data: lookupResult() }),
  };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    sent.push({ method: init?.method ?? 'GET', path: url.pathname, body });
    return resolveHandler(url.pathname)(body, init?.signal);
  });
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => {
    dismissToast();
    closeAllLayers();
    closeGrammar(false);
  });
  cleanup();
});

function renderHosts(extra?: ReactNode, customClient?: QueryClient) {
  const queryClient =
    customClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  return render(
    <QueryClientProvider client={queryClient}>
      <header data-top-bar style={{ height: 69 }}>
        Top bar
      </header>
      <main>
        <p>Blank page text</p>
        {extra}
      </main>
      <GrammarHost />
      <LookupHost />
      <ToastViewport />
    </QueryClientProvider>,
  );
}

function openSentence(overrides: Partial<GrammarRequest> = {}) {
  act(() =>
    currentGrammar()?.openGrammar({
      articleId: 'article-1',
      sentenceIndex: 0,
      sentenceText: SENTENCE,
      ...overrides,
    }),
  );
}

const grammarCard = (index = 0) =>
  screen.getByRole('region', { name: `Grammar of sentence ${index + 1}` });

const noGrammarCard = () =>
  expect(screen.queryByRole('region', { name: /^Grammar of/ })).toBeNull();

async function waitForReady(index = 0) {
  await waitFor(() =>
    expect(
      within(grammarCard(index)).getByRole('button', { name: 'Refresh this analysis' }),
    ).toBeEnabled(),
  );
  return grammarCard(index);
}

describe('sentence grammar analysis', () => {
  it('shows loading state immediately, then renders chunks, main verb, tree and translation', async () => {
    const pending = deferred();
    answer('grammar', () => pending.promise);
    renderHosts();

    openSentence();

    const loading = grammarCard();
    expect(within(loading).getByText('Sentence grammar')).toBeVisible();
    expect(within(loading).getByText('Analyzing…')).toBeVisible();
    expect(within(loading).getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();
    expect(loading.querySelectorAll('.opacity-70')).toHaveLength(5);
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/api/articles/article-1/sentences/0/grammar',
      body: undefined,
    });

    pending.settle(json(201, { data: grammarResult() }));
    const ready = await waitForReady();

    expect(within(ready).getByRole('heading', { level: 3, name: 'Sentence' })).toBeVisible();
    expect(within(ready).getByRole('heading', { level: 3, name: 'Structure' })).toBeVisible();
    expect(within(ready).getByRole('heading', { level: 3, name: 'Translation' })).toBeVisible();
    expect(ready.querySelectorAll('[data-chunk-bar]')).toHaveLength(1);
    const mainVerb = ready.querySelector('.font-bold.text-accent');
    expect(mainVerb).not.toBeNull();
    expect(mainVerb).toHaveTextContent('tested');
    expect(within(ready).getByText('主语')).toBeVisible();
    expect(within(ready).getByText('谓语动词')).toBeVisible();
    expect(within(ready).getByText('过去时主干动词')).toBeVisible();
    expect(within(ready).getByText('定语从句')).toBeVisible();
    expect(within(ready).getByText('修饰 shields')).toBeVisible();
    expect(within(ready).getByText('介词短语')).toBeVisible();
    expect(within(ready).getByText('工程师们测试了保护月球宇航员的耐用防护罩。')).toBeVisible();
    expect(within(ready).queryByRole('button', { name: 'Select words for lookup' })).toBeNull();
  });

  it('omits chunk bars when the sentence has only one chunk', async () => {
    answer('grammar', () =>
      json(200, {
        data: grammarResult({
          chunks: [[0, SECOND_SENTENCE.length]],
          mainVerbs: [[5, 11]],
          tree: [
            { role: '主语', start: 0, end: 4, noteZh: null, children: [] },
            { role: '谓语动词', start: 5, end: 11, noteZh: null, children: [] },
          ],
          translationZh: '灰尘附着在每个表面上。',
        }),
      }),
    );
    renderHosts();

    openSentence({ sentenceIndex: 1, sentenceText: SECOND_SENTENCE });
    const ready = await waitForReady(1);

    expect(ready.querySelectorAll('[data-chunk-bar]')).toHaveLength(0);
    expect(ready.querySelector('.font-bold.text-accent')).toHaveTextContent('clings');
  });

  it('caps height below the top bar and shows scroll thumb and clip shadows when overflowing', async () => {
    const manyNodes: GrammarTreeNode[] = Array.from({ length: 22 }, (_, index) => ({
      role: index === 0 ? '谓语动词' : '状语',
      start: 0,
      end: SENTENCE.length,
      noteZh: `第 ${index + 1} 条补充说明文字，用于让语法树高度超过浮窗上限`,
      children: [],
    }));
    answer('grammar', () => json(200, { data: grammarResult({ tree: manyNodes }) }));
    renderHosts();

    openSentence();
    const ready = await waitForReady();

    await waitFor(() => {
      expect(ready.querySelector('[data-scroll-thumb]')).not.toBeNull();
    });
    expect(ready.querySelector('[data-scroll-shadow="bottom"]')).not.toBeNull();
    expect(ready.querySelector('[data-scroll-shadow="top"]')).toBeNull();

    const body = ready.querySelector<HTMLElement>('[data-floating-body]') as HTMLElement;
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);

    act(() => {
      body.scrollTop = body.scrollHeight;
      body.dispatchEvent(new Event('scroll'));
    });

    await waitFor(() => {
      expect(ready.querySelector('[data-scroll-shadow="top"]')).not.toBeNull();
    });
    expect(ready.querySelector('[data-scroll-shadow="bottom"]')).toBeNull();
  });

  it('shows failure with Retry and reloads when Retry is clicked', async () => {
    answer('grammar', () => json(503, errorBody('UNAVAILABLE', true)));
    renderHosts();

    openSentence();
    const alert = await within(grammarCard()).findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't analyze this sentence.Retry");
    expect(
      within(grammarCard()).getByRole('button', { name: 'Refresh this analysis' }),
    ).toBeDisabled();

    answer('grammar', () => json(201, { data: grammarResult() }));
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitForReady();
    expect(sent).toHaveLength(2);
  });

  it('omits Retry on a non-retryable failure such as 401 after session renewal', async () => {
    const accessClient = createAccessHandledClient({
      renewSession: async () => true,
      openSignIn: vi.fn(),
      accessChanged: vi.fn(),
    });
    answer('grammar', () => json(401, errorBody('UNAUTHENTICATED')));
    renderHosts(undefined, accessClient);

    openSentence();
    const alert = await within(grammarCard()).findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't analyze this sentence.");
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows offline message with Retry on network failure and when navigator.onLine is false', async () => {
    answer('grammar', () => Promise.reject(new TypeError('Failed to fetch')));
    renderHosts();

    openSentence();
    const alert = await within(grammarCard()).findByRole('alert');
    expect(alert).toHaveTextContent("You're offline. Connect to analyze sentences.Retry");

    act(() => closeGrammar(false));
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    openSentence();
    const offlineAlert = await within(grammarCard()).findByRole('alert');
    expect(offlineAlert).toHaveTextContent("You're offline. Connect to analyze sentences.Retry");
    expect(sent).toHaveLength(1);
    onlineSpy.mockRestore();
  });

  it('deduplicates clicks on the same sentence while loading or ready, and discards stale responses when switching', async () => {
    const firstPending = deferred();
    const secondPending = deferred();
    answer('/api/articles/article-1/sentences/0/grammar', () => firstPending.promise);
    answer('/api/articles/article-1/sentences/1/grammar', () => secondPending.promise);
    renderHosts();

    openSentence({ sentenceIndex: 0, sentenceText: SENTENCE });
    openSentence({ sentenceIndex: 0, sentenceText: SENTENCE });
    expect(sent).toHaveLength(1);

    openSentence({ sentenceIndex: 1, sentenceText: SECOND_SENTENCE });
    expect(sent).toHaveLength(2);
    expect(grammarCard(1)).toBeVisible();

    // Settling the first sentence's stale response must not overwrite sentence 2.
    firstPending.settle(json(201, { data: grammarResult() }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(within(grammarCard(1)).getByText('Analyzing…')).toBeVisible();

    secondPending.settle(
      json(201, {
        data: grammarResult({
          id: 'analysis-second',
          chunks: [[0, SECOND_SENTENCE.length]],
          mainVerbs: [[5, 11]],
          tree: [
            { role: '主语', start: 0, end: 4, noteZh: null, children: [] },
            { role: '谓语动词', start: 5, end: 11, noteZh: null, children: [] },
          ],
          translationZh: '灰尘附着在每个表面上。',
        }),
      }),
    );
    await waitForReady(1);
    expect(within(grammarCard(1)).getByText('灰尘附着在每个表面上。')).toBeVisible();

    // Clicking the already-ready sentence does not send another request.
    openSentence({ sentenceIndex: 1, sentenceText: SECOND_SENTENCE });
    expect(sent).toHaveLength(2);
  });

  it('closes card, navigates to Articles and shows notice on 404 during initial analysis', async () => {
    answer('grammar', () => json(404, errorBody('NOT_FOUND')));
    renderHosts();

    openSentence();

    expect(await screen.findByText('This article is no longer available.')).toBeVisible();
    expect(router.push).toHaveBeenCalledWith('/');
    noGrammarCard();
  });

  it('delegates 404 article-gone handling to the registered bridge handler when mounted', async () => {
    const onArticleGone = vi.fn();
    const remove = provideArticleGone(onArticleGone);
    try {
      answer('grammar', () => json(404, errorBody('NOT_FOUND')));
      renderHosts();

      openSentence({ articleId: 'article-gone' });

      await waitFor(() => expect(onArticleGone).toHaveBeenCalledExactlyOnceWith('article-gone'));
      noGrammarCard();
      expect(router.push).not.toHaveBeenCalled();
      expect(screen.queryByText('This article is no longer available.')).toBeNull();
    } finally {
      remove();
    }
  });

  it('remounts card when switching directly between sentences, moving focus and resetting scroll', async () => {
    const overflowingTree = (text: string): GrammarTreeNode[] =>
      Array.from({ length: 22 }, (_, index) => ({
        role: index === 0 ? '谓语动词' : '状语',
        start: 0,
        end: text.length,
        noteZh: `第 ${index + 1} 条补充说明文字，用于让语法树高度超过浮窗上限`,
        children: [],
      }));
    answer('/api/articles/article-1/sentences/0/grammar', () =>
      json(200, { data: grammarResult({ tree: overflowingTree(SENTENCE) }) }),
    );
    answer('/api/articles/article-1/sentences/1/grammar', () =>
      json(200, {
        data: grammarResult({
          id: 'analysis-2',
          chunks: [[0, SECOND_SENTENCE.length]],
          mainVerbs: [[5, 11]],
          tree: overflowingTree(SECOND_SENTENCE),
          translationZh: '灰尘附着在每个表面上。',
        }),
      }),
    );
    renderHosts(
      <button type="button" aria-label="Analyze sentence 2">
        Analyze 2
      </button>,
    );

    openSentence({ sentenceIndex: 0, sentenceText: SENTENCE });
    const firstCard = await waitForReady(0);
    const firstBody = firstCard.querySelector<HTMLElement>('[data-floating-body]') as HTMLElement;
    await waitFor(() => expect(firstBody.scrollHeight).toBeGreaterThan(firstBody.clientHeight));
    act(() => {
      firstBody.scrollTop = firstBody.scrollHeight;
      firstBody.dispatchEvent(new Event('scroll'));
    });
    expect(firstBody.scrollTop).toBeGreaterThan(0);

    const trigger2 = screen.getByRole('button', { name: 'Analyze sentence 2' });
    trigger2.focus();
    expect(document.activeElement).toBe(trigger2);

    openSentence({ sentenceIndex: 1, sentenceText: SECOND_SENTENCE });
    const secondCard = await waitForReady(1);
    const secondBody = secondCard.querySelector<HTMLElement>('[data-floating-body]') as HTMLElement;

    expect(secondCard).not.toBe(firstCard);
    expect(document.activeElement).toBe(secondCard);
    expect(secondBody.scrollTop).toBe(0);
  });

  it('aborts in-flight initial and refresh requests and resets floating stack state on unmount', async () => {
    const initialPending = deferred();
    let initialSignal: AbortSignal | null | undefined;
    answer('grammar', (_body, signal) => {
      initialSignal = signal;
      return initialPending.promise;
    });
    const firstMount = renderHosts();

    openSentence();
    expect(isGrammarOpen()).toBe(true);
    expect(initialSignal?.aborted).toBe(false);

    firstMount.unmount();
    expect(initialSignal?.aborted).toBe(true);
    expect(isGrammarOpen()).toBe(false);
    expect(useGrammarStore.getState().card).toBeNull();

    initialPending.settle(json(503, errorBody('UNAVAILABLE', true)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isGrammarOpen()).toBe(false);
    expect(useGrammarStore.getState().card).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    const refreshPending = deferred();
    let refreshSignal: AbortSignal | null | undefined;
    answer('grammar', () => json(200, { data: grammarResult() }));
    answer('refresh', (_body, signal) => {
      refreshSignal = signal;
      return refreshPending.promise;
    });
    const secondMount = renderHosts();

    openSentence();
    const ready = await waitForReady();
    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this analysis' }));
    expect(refreshSignal?.aborted).toBe(false);

    secondMount.unmount();
    expect(refreshSignal?.aborted).toBe(true);
    expect(isGrammarOpen()).toBe(false);
    expect(useGrammarStore.getState().card).toBeNull();

    refreshPending.settle(json(409, errorBody('CONFLICT')));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isGrammarOpen()).toBe(false);
    expect(useGrammarStore.getState().card).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('refreshing grammar analysis', () => {
  it('keeps existing content while spinning and replaces it on success without a toast', async () => {
    const pending = deferred();
    answer('refresh', () => pending.promise);
    renderHosts();

    openSentence();
    const ready = await waitForReady();
    const refreshButton = within(ready).getByRole('button', { name: 'Refresh this analysis' });

    await userEvent.click(refreshButton);

    expect(refreshButton).toBeDisabled();
    expect(refreshButton).toHaveAttribute('aria-busy', 'true');
    expect(within(ready).getByText('工程师们测试了保护月球宇航员的耐用防护罩。')).toBeVisible();
    expect(sent[1]).toEqual({
      method: 'POST',
      path: '/api/articles/article-1/sentences/0/grammar/analysis-1/refresh',
      body: { operationId: expect.any(String) },
    });

    pending.settle(
      json(200, {
        data: grammarResult({
          id: 'analysis-2',
          translationZh: '更新后的整句中文翻译。',
        }),
      }),
    );
    await waitFor(() => expect(within(ready).getByText('更新后的整句中文翻译。')).toBeVisible());
    expect(refreshButton).toBeEnabled();
    expect(screen.queryByText('This analysis was just updated.')).toBeNull();
  });

  it('keeps old content on refresh failure and retries with the same operationId', async () => {
    answer('refresh', () => json(503, errorBody('UNAVAILABLE', true)));
    renderHosts();

    openSentence();
    const ready = await waitForReady();
    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this analysis' }));

    const noticeText = await screen.findByText("Couldn't refresh the analysis.");
    expect(within(ready).getByText('工程师们测试了保护月球宇航员的耐用防护罩。')).toBeVisible();
    const toast = noticeText.closest('[role="status"]') as HTMLElement;

    answer('refresh', () =>
      json(200, {
        data: grammarResult({ id: 'analysis-2', translationZh: '重试刷新后的翻译。' }),
      }),
    );
    await userEvent.click(within(toast).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(within(ready).getByText('重试刷新后的翻译。')).toBeVisible());
    expect(sent[2].body?.operationId).toBe(sent[1].body?.operationId);
  });

  it('auto-refetches cached analysis and shows notice on 409 CONFLICT', async () => {
    let grammarCalls = 0;
    answer('grammar', () => {
      grammarCalls += 1;
      return json(200, {
        data: grammarResult(
          grammarCalls === 1
            ? {}
            : { id: 'analysis-9', translationZh: '他人刚刷新后的最新分析翻译。' },
        ),
      });
    });
    answer('refresh', () => json(409, errorBody('CONFLICT')));
    renderHosts();

    openSentence();
    const ready = await waitForReady();
    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this analysis' }));

    expect(await screen.findByText('This analysis was just updated.')).toBeVisible();
    await waitFor(() =>
      expect(within(ready).getByText('他人刚刷新后的最新分析翻译。')).toBeVisible(),
    );
    expect(sent.map((entry) => entry.path)).toEqual([
      '/api/articles/article-1/sentences/0/grammar',
      '/api/articles/article-1/sentences/0/grammar/analysis-1/refresh',
      '/api/articles/article-1/sentences/0/grammar',
    ]);
  });

  it('closes card and navigates to Articles on 404 during refresh', async () => {
    answer('refresh', () => json(404, errorBody('NOT_FOUND')));
    renderHosts();

    openSentence();
    const ready = await waitForReady();
    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this analysis' }));

    expect(await screen.findByText('This article is no longer available.')).toBeVisible();
    expect(router.push).toHaveBeenCalledWith('/');
    noGrammarCard();
  });

  it('closes card on an access error that leaves the page during refresh', async () => {
    const accessChanged = vi.fn();
    const accessClient = createAccessHandledClient({
      renewSession: async () => false,
      openSignIn: vi.fn(),
      accessChanged,
    });
    answer('refresh', () => json(403, errorBody('NOT_A_MEMBER')));
    renderHosts(undefined, accessClient);

    openSentence();
    const ready = await waitForReady();
    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this analysis' }));

    await waitFor(() => expect(accessChanged).toHaveBeenCalledTimes(1));
    noGrammarCard();
    expect(isGrammarOpen()).toBe(false);
  });
});

describe('floating stack, nested lookup and focus flow', () => {
  it('stacks a nested lookup when tapping a word in Sentence or tree, shifts grammar card left and inert, and layers Escape', async () => {
    renderHosts();

    openSentence();
    const card = await waitForReady();

    // Tap a word in the Sentence section.
    const sentenceParagraph = card.querySelector<HTMLElement>(
      '[data-grammar-group="sentence"]',
    ) as HTMLElement;
    await userEvent.click(within(sentenceParagraph).getByText('resilient'));

    const lookup = await screen.findByRole('region', { name: 'Explanation of resilient' });
    await waitFor(() =>
      expect(within(lookup).getByRole('button', { name: 'Play word' })).toBeVisible(),
    );
    expect(sent.at(-1)).toEqual({
      method: 'POST',
      path: '/api/lookups',
      body: {
        operationId: expect.any(String),
        context: { kind: 'article', articleId: 'article-1', firstSentence: 0, lastSentence: 0 },
        selection: { start: 17, end: 26 },
      },
    });
    expect(card).toHaveAttribute('inert');
    expect(card.style.transform).toBe('translateX(-8px)');
    expect(lookup).not.toHaveAttribute('inert');

    // First Escape closes only the lookup layer and returns focus to the grammar card.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Explanation/ })).toBeNull();
    expect(card).not.toHaveAttribute('inert');
    await waitFor(() => expect(document.activeElement).toBe(card));

    // Tap a word inside a syntax tree node.
    const tree = card.querySelector<HTMLElement>('.grammar-tree') as HTMLElement;
    await userEvent.click(within(tree).getByText('protect'));
    await screen.findByRole('region', { name: 'Explanation of resilient' });
    expect(sent.at(-1)?.body).toMatchObject({
      context: { kind: 'article', articleId: 'article-1', firstSentence: 0, lastSentence: 0 },
      selection: { start: 40, end: 47 },
    });

    // Drag-selecting across the chunk bar in Sentence maps to clean sentence offsets.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(card).not.toHaveAttribute('inert'));
    dragSelectWords(sentenceParagraph, 'shields', 'protect');
    await waitFor(() => expect(sent.at(-1)?.path).toBe('/api/lookups'));
    expect(sent.at(-1)?.body).toMatchObject({
      selection: { start: 27, end: 47 },
    });

    // Two Escapes unwind lookup then grammar card.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Explanation/ })).toBeNull();
    expect(card).toBeVisible();
    await userEvent.keyboard('{Escape}');
    noGrammarCard();
  });

  it('closes grammar card on root lookup, closes lookup layers on grammar open, and closes on sign-out', async () => {
    renderHosts();

    openSentence();
    await waitForReady();

    act(() =>
      currentLookup()?.lookUp({
        context: { kind: 'article', articleId: 'article-1', firstSentence: 0, lastSentence: 0 },
        contextText: SENTENCE,
        selection: { start: 17, end: 26 },
      }),
    );
    expect(await screen.findByRole('region', { name: 'Explanation of resilient' })).toBeVisible();
    noGrammarCard();

    openSentence();
    await waitForReady();
    expect(screen.queryByRole('region', { name: /^Explanation/ })).toBeNull();

    act(() => runSignOutCleanups());
    noGrammarCard();
  });

  it('returns focus to trigger on keyboard close when keyboard-opened, and does not steal focus when pointer-opened or closed outside', async () => {
    renderHosts(
      <button type="button" aria-label="Analyze sentence 1">
        Analyze
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Analyze sentence 1' });

    // Keyboard open + Escape restores focus to trigger.
    openSentence({ trigger, keyboardOpened: true });
    await waitForReady();
    await userEvent.keyboard('{Escape}');
    noGrammarCard();
    expect(document.activeElement).toBe(trigger);

    // Keyboard open + outside pointer click does NOT steal focus back to trigger.
    openSentence({ trigger, keyboardOpened: true });
    await waitForReady();
    await userEvent.click(screen.getByText('Blank page text'));
    noGrammarCard();
    expect(document.activeElement).not.toBe(trigger);

    // Pointer open + Escape does NOT steal focus back to trigger.
    openSentence({ trigger, keyboardOpened: false });
    await waitForReady();
    await userEvent.keyboard('{Escape}');
    noGrammarCard();
    expect(document.activeElement).not.toBe(trigger);

    // Pointer open followed by keyboard re-activation of the same sentence moves focus into the
    // open card without re-requesting and restores focus to trigger on Escape.
    const requestsBefore = sent.length;
    openSentence({ trigger, keyboardOpened: false });
    const card = await waitForReady();
    expect(sent).toHaveLength(requestsBefore + 1);

    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    openSentence({ trigger, keyboardOpened: true });
    expect(document.activeElement).toBe(card);
    expect(sent).toHaveLength(requestsBefore + 1);

    await userEvent.keyboard('{Escape}');
    noGrammarCard();
    expect(document.activeElement).toBe(trigger);
  });

  it('refreshes with r when topmost and ready, and opens Select words with w for nested lookup without adding a visible button', async () => {
    const initialPending = deferred();
    const refreshPending = deferred();
    answer('grammar', () => initialPending.promise);
    answer('refresh', () => refreshPending.promise);
    renderHosts(
      <button type="button" aria-label="Analyze sentence 1">
        Analyze
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Analyze sentence 1' });

    openSentence({ trigger, keyboardOpened: true });
    const loadingCard = grammarCard();

    // While loading, r does not send a refresh request.
    await userEvent.keyboard('r');
    expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(0);

    initialPending.settle(json(201, { data: grammarResult() }));
    const card = await waitForReady();
    // No visible Select words button is added to the grammar card.
    expect(within(card).queryByRole('button', { name: 'Select words for lookup' })).toBeNull();
    expect(within(card).getAllByRole('button')).toHaveLength(2);

    // Pressing r when ready refreshes once and ignores a second r while refreshing.
    await userEvent.keyboard('r');
    await waitFor(() =>
      expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(1),
    );
    await userEvent.keyboard('r');
    expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(1);
    refreshPending.settle(
      json(200, {
        data: grammarResult({ id: 'analysis-2', translationZh: '快捷键刷新后的翻译。' }),
      }),
    );
    await waitFor(() => expect(within(card).getByText('快捷键刷新后的翻译。')).toBeVisible());

    // Pressing w opens Select words for this sentence (no Sentence dropdown); Escape restores focus to card.
    await userEvent.keyboard('w');
    const dialog = screen.getByRole('dialog', { name: 'Select words' });
    expect(dialog).toBeVisible();
    expect(within(dialog).queryByRole('combobox', { name: 'Sentence' })).toBeNull();
    // Grammar card shortcuts are ignored while Select words popover is open.
    await userEvent.keyboard('r');
    expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(1);

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    expect(document.activeElement).toBe(card);

    // Pressing w again and confirming with Enter pushes a nested lookup layer on top of the grammar card.
    await userEvent.keyboard('w');
    const dialogAgain = screen.getByRole('dialog', { name: 'Select words' });
    const fromSelect = within(dialogAgain).getByRole('combobox', { name: 'From' });
    await userEvent.selectOptions(fromSelect, '2');
    fromSelect.focus();
    await userEvent.keyboard('{Enter}');

    const lookup = await screen.findByRole('region', { name: 'Explanation of resilient' });
    await waitFor(() =>
      expect(within(lookup).getByRole('button', { name: 'Play word' })).toBeVisible(),
    );
    expect(sent.at(-1)?.body).toMatchObject({
      context: { kind: 'article', articleId: 'article-1', firstSentence: 0, lastSentence: 0 },
      selection: { start: 17, end: 26 },
    });
    expect(card).toHaveAttribute('inert');
    expect(card.style.transform).toBe('translateX(-8px)');

    // While nested lookup is on top, grammar card ignores r (lookup handles its own keys).
    const grammarRefreshesBefore = sent.filter((item) => item.path.includes('/grammar/')).length;
    await userEvent.keyboard('r');
    expect(sent.filter((item) => item.path.includes('/grammar/'))).toHaveLength(
      grammarRefreshesBefore,
    );

    // Escape closes nested lookup and restores focus to the grammar card; next Escape closes grammar card.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /^Explanation/ })).toBeNull();
    expect(card).not.toHaveAttribute('inert');
    await waitFor(() => expect(document.activeElement).toBe(card));
    expect(loadingCard).toBe(card);

    await userEvent.keyboard('{Escape}');
    noGrammarCard();
    expect(document.activeElement).toBe(trigger);
  });

  it('ignores r and w when a modifier is held or a text input is focused', async () => {
    renderHosts();
    openSentence();
    await waitForReady();

    for (const key of ['r', 'w']) {
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }),
        );
      });
    }
    expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(0);
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();

    const input = document.createElement('input');
    input.type = 'text';
    document.body.append(input);
    try {
      input.focus();
      await userEvent.keyboard('r');
      await userEvent.keyboard('w');
      expect(sent.filter((item) => item.path.endsWith('/refresh'))).toHaveLength(0);
      expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    } finally {
      input.remove();
    }
  });
});
