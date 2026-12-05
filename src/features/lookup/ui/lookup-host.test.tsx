// The explanations (.docs/design/screens.md, 查词, screens 20–27 and 56–57) against stand-ins for
// the lookup and playback endpoints and the audio element: loading, the explanation and its
// examples, failure with Retry, offline, a selection that is too long or crosses a hidden word, a
// nested lookup, a new example, word audio being made and unavailable, the saver seam and the
// Select words helper.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  getLookupCount,
  onCloseGrammarCard,
  setGrammarOpen,
} from '../../../lib/ui/floating-stack.ts';
import {
  currentLookup,
  provideWordSaver,
  type LookupTarget,
  type SelectionToolRequest,
} from '../../../lib/ui/lookup-bridge.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import { setSpeechElementFactory, type SpeechElement } from '../../../lib/ui/speech-audio.ts';
import { dragSelectWords, waitSelectionTurn } from '../../../lib/ui/testing.ts';
import { dismissToast, ToastViewport } from '../../../lib/ui/toast.tsx';
import { ReaderText } from '../../reading/ui/reader-text.tsx';
import { LookupHost } from './lookup-host.tsx';
import { closeAllLayers } from './lookup-store.ts';
import { closeSelectionTool } from './selection-tool.tsx';

vi.mock('next/navigation', () => ({
  usePathname: () => '/articles/a',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const fetchMock = vi.spyOn(window, 'fetch');

type Sent = { path: string; body: Record<string, unknown> };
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

const SENTENCE = 'Engineers want equipment that is resilient enough to keep working.';
const FIRST_EXAMPLE = 'The new coating keeps the camera resilient in harsh desert conditions.';
const SECOND_EXAMPLE = 'Resilient materials return to their shape after being bent or pressed.';

function lookupResult(overrides: Record<string, unknown> = {}) {
  return {
    id: 'lookup-1',
    selectedText: 'resilient',
    lemma: 'resilient',
    pos: 'adjective',
    meaningZh: '有韧性的；经得起损耗的',
    examples: [
      { id: 'example-1', position: 0, text: FIRST_EXAMPLE, targetRanges: [[33, 42]] },
      { id: 'example-2', position: 1, text: SECOND_EXAMPLE, targetRanges: [[0, 9]] },
    ],
    savedCardId: null,
    ...overrides,
  };
}

const coating = lookupResult({
  id: 'lookup-2',
  selectedText: 'coating',
  lemma: 'coating',
  pos: 'noun',
  meaningZh: '涂层；覆盖层',
});

type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;

let handlers: Record<string, Handler>;

function answer(path: string, handler: Handler) {
  handlers[path] = handler;
}

/** A promise the test settles, for a request that stays pending until then. */
function deferred() {
  let settle: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

class FakeSpeech extends EventTarget implements SpeechElement {
  src = '';
  plays: string[] = [];
  play(): Promise<void> {
    if (this.src) {
      this.plays.push(this.src);
    }
    return Promise.resolve();
  }
  pause(): void {}
}

let speech: FakeSpeech;

function handlerFor(path: string): Handler {
  return (
    handlers[path] ??
    (path.endsWith('/refresh') ? handlers.refresh : undefined) ??
    (() => json(500, errorBody('INTERNAL', true)))
  );
}

beforeEach(() => {
  sent.length = 0;
  handlers = { '/api/lookups': () => json(201, { data: lookupResult() }) };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    sent.push({ path: url.pathname, body });
    return handlerFor(url.pathname)(body);
  });
  speech = new FakeSpeech();
  setSpeechElementFactory(() => speech);
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => {
    dismissToast();
    closeAllLayers();
    closeSelectionTool();
  });
  cleanup();
});

function renderHost(extra?: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <main>
        <p>Blank page text</p>
        {extra}
      </main>
      <LookupHost />
      <ToastViewport />
    </QueryClientProvider>,
  );
}

function articleSelectionRequest(anchor: HTMLElement): SelectionToolRequest {
  return {
    anchor,
    context: {
      kind: 'article',
      articleId: 'article-1',
      sentences: [
        { index: 0, paragraphIndex: 0, text: 'Moon dust is fine.' },
        { index: 1, paragraphIndex: 0, text: SENTENCE },
      ],
    },
  };
}

function wordTarget(word = 'resilient', text = SENTENCE): LookupTarget {
  const start = text.indexOf(word);
  return {
    context: { kind: 'article', articleId: 'article-1', firstSentence: 2, lastSentence: 2 },
    contextText: text,
    selection: { start, end: start + word.length },
  };
}

function lookUp(target: LookupTarget = wordTarget()) {
  act(() => currentLookup()?.lookUp(target));
}

const layer = (name: string) => screen.getByRole('region', { name: `Explanation of ${name}` });

const noLayers = () => expect(screen.queryByRole('region', { name: /^Explanation/ })).toBeNull();

/** The explanation of the lemma, once it shows the explanation rather than its loading state. */
async function explained(name = 'resilient') {
  await waitFor(() => within(layer(name)).getByRole('button', { name: 'Play word' }));
  return layer(name);
}

/** The text of the example an explanation shows. */
function shownExample(region: HTMLElement) {
  return region.querySelector('[data-lookup-text]')?.textContent;
}

describe('an explanation', () => {
  it('appears at once while it loads, then shows the lemma, meaning and examples', async () => {
    const pending = deferred();
    answer('/api/lookups', () => pending.promise);
    renderHost();

    lookUp(wordTarget('ilien'));

    const loading = layer('resilient');
    expect(within(loading).getByText('Word explanation')).toBeVisible();
    expect(within(loading).getByRole('heading', { name: 'resilient' })).toBeVisible();
    expect(within(loading).getByText('Explaining…')).toBeVisible();
    expect(within(loading).getByRole('button', { name: 'Add word' })).toBeDisabled();
    expect(sent[0]).toEqual({
      path: '/api/lookups',
      body: {
        operationId: expect.any(String),
        context: { kind: 'article', articleId: 'article-1', firstSentence: 2, lastSentence: 2 },
        selection: { start: 33, end: 42 },
      },
    });

    pending.settle(json(201, { data: lookupResult() }));
    const ready = await explained();
    expect(within(ready).getByText('adjective')).toBeVisible();
    expect(within(ready).getByText('有韧性的；经得起损耗的')).toBeVisible();
    expect(within(ready).getByText('1 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(FIRST_EXAMPLE);
    expect(within(ready).getByText('resilient', { selector: 'mark span' })).toBeVisible();
    expect(within(ready).getByRole('button', { name: 'Previous example' })).toBeDisabled();
    expect(within(ready).getByRole('button', { name: 'Add word' })).toBeDisabled();
  });

  it('moves between the examples with a notice, without wrapping around', async () => {
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Next example' }));

    expect(within(ready).getByText('2 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(SECOND_EXAMPLE);
    expect(within(ready).getByRole('button', { name: 'Next example' })).toBeDisabled();
    expect(await screen.findByText('Example 2 of 2')).toBeVisible();
    expect(sent).toHaveLength(1);
  });

  it('says it could not explain, and sends the same request again on Retry', async () => {
    answer('/api/lookups', () => json(503, errorBody('UNAVAILABLE', true)));
    renderHost();
    lookUp();

    const alert = await within(layer('resilient')).findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't explain this.Retry");
    expect(within(layer('resilient')).getByRole('button', { name: 'Add word' })).toBeDisabled();

    answer('/api/lookups', () => json(201, { data: lookupResult() }));
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await explained();
    expect(sent[1].body.operationId).toBe(sent[0].body.operationId);
  });

  it('says the device is offline when the request gets no response', async () => {
    answer('/api/lookups', () => Promise.reject(new TypeError('Failed to fetch')));
    renderHost();
    lookUp();

    const alert = await within(layer('resilient')).findByRole('alert');
    expect(alert).toHaveTextContent("You're offline. Connect to look up words.Retry");
  });

  it('shows a failure the request cannot fix without Retry', async () => {
    answer('/api/lookups', () => json(404, errorBody('NOT_FOUND')));
    renderHost();
    lookUp();

    const alert = await within(layer('resilient')).findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't explain this.");
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('opens nothing for a selection of more than 8 words and says so', async () => {
    renderHost();

    lookUp({ ...wordTarget(), selection: { start: 0, end: SENTENCE.indexOf(' keep') + 5 } });

    expect(await screen.findByText('Select up to 8 words.')).toBeVisible();
    noLayers();
    expect(sent).toHaveLength(0);
  });

  it('closes and says so when the server finds the selection too long', async () => {
    answer('/api/lookups', () => json(422, errorBody('INVALID_INPUT')));
    renderHost();
    lookUp();

    expect(await screen.findByText('Select up to 8 words.')).toBeVisible();
    noLayers();
  });

  it('closes and says so when the server finds the selection crossing a hidden word', async () => {
    answer('/api/lookups', () => json(422, errorBody('HIDDEN_RANGE')));
    renderHost();
    lookUp();

    expect(await screen.findByText('Select words on one side of the blank.')).toBeVisible();
    noLayers();
    expect(screen.queryByText("Couldn't explain this.")).toBeNull();
  });

  it('closes with its close button, a press on a blank part of the page, or Escape', async () => {
    renderHost();
    lookUp();
    const ready = await explained();
    await userEvent.click(within(ready).getByRole('button', { name: 'Close this explanation' }));
    noLayers();

    lookUp();
    await explained();
    await userEvent.click(screen.getByText('Blank page text'));
    noLayers();

    lookUp();
    await explained();
    await userEvent.keyboard('{Escape}');
    noLayers();
  });
});

describe('a nested explanation', () => {
  it('opens on top for a word of an example, with the one below set aside', async () => {
    renderHost();
    lookUp();
    const below = await explained();
    answer('/api/lookups', () => json(201, { data: coating }));

    await userEvent.click(within(below).getByText('coating'));

    const top = await explained('coating');
    expect(sent[1].body).toMatchObject({
      context: { kind: 'lookup-example', lookupId: 'lookup-1', exampleId: 'example-1' },
      selection: { start: 8, end: 15 },
    });
    expect(below).toHaveAttribute('inert');
    expect(below.style.transform).toBe('translateX(-8px)');
    expect(top).not.toHaveAttribute('inert');

    await userEvent.click(within(top).getByRole('button', { name: 'Close this explanation' }));
    expect(layer('resilient')).not.toHaveAttribute('inert');
  });

  it('gives way to one word chosen outside the explanations', async () => {
    renderHost();
    lookUp();
    await explained();
    answer('/api/lookups', () => json(201, { data: coating }));

    lookUp(wordTarget('equipment'));

    await explained('coating');
    expect(screen.getAllByRole('region', { name: /^Explanation/ })).toHaveLength(1);
  });
});

describe('a new example', () => {
  it('replaces the shown example', async () => {
    const pending = deferred();
    answer('refresh', () => pending.promise);
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this example' }));

    expect(sent[1].path).toBe('/api/lookups/lookup-1/examples/example-1/refresh');
    expect(within(ready).getByRole('button', { name: 'Refresh this example' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    const text = 'A resilient team keeps working when the weather turns bad.';
    pending.settle(
      json(200, { data: { id: 'example-3', position: 0, text, targetRanges: [[2, 11]] } }),
    );
    await waitFor(() => expect(shownExample(ready)).toBe(text));
    expect(within(ready).getByText('1 / 2')).toBeVisible();
  });

  it('keeps the old example when it fails, and offers Retry with the same request', async () => {
    answer('refresh', () => json(503, errorBody('UNAVAILABLE', true)));
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this example' }));

    const notice = await screen.findByText("Couldn't get a new example.");
    expect(shownExample(ready)).toBe(FIRST_EXAMPLE);
    const toast = notice.closest('[role="status"]') as HTMLElement;
    await userEvent.click(within(toast).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2].body.operationId).toBe(sent[1].body.operationId);
  });

  it('reads the explanation again when another device changed it', async () => {
    answer('refresh', () => json(409, errorBody('CONFLICT')));
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this example' }));

    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    await waitFor(() => expect(sent.at(-1)?.path).toBe('/api/lookups'));
    expect(sent.at(-1)?.body.operationId).not.toBe(sent[0].body.operationId);
  });
});

describe('word and example audio', () => {
  it('spins while the audio is made, then plays it', async () => {
    const pending = deferred();
    answer('/api/media/playback', () => pending.promise);
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Play word' }));

    expect(sent[1]).toEqual({
      path: '/api/media/playback',
      body: { kind: 'lookup-word', lookupId: 'lookup-1' },
    });
    expect(within(ready).getByRole('button', { name: 'Generating word audio' })).toBeVisible();
    const url = 'https://audio.test/word.mp3';
    pending.settle(
      json(200, { data: { url, expiresAt: '2026-11-23T10:10:00.000Z', durationMs: 600 } }),
    );
    await waitFor(() => expect(speech.plays).toEqual([url]));
    expect(within(ready).getByRole('button', { name: 'Play word' })).toBeVisible();
  });

  it('says the audio is not available, with Retry', async () => {
    answer('/api/media/playback', () => json(503, errorBody('UNAVAILABLE', true)));
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Play example' }));

    const alert = await within(ready).findByRole('alert');
    expect(alert).toHaveTextContent("Audio isn't available right now.Retry");
    expect(sent[1].body).toEqual({
      kind: 'lookup-example',
      lookupId: 'lookup-1',
      exampleId: 'example-1',
    });
  });

  it('reuses a cached word URL across repeated plays, fetches examples separately, and clears cache on sign-out', async () => {
    let playbackCount = 0;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    answer('/api/media/playback', (body) => {
      playbackCount += 1;
      const suffix = body.kind === 'lookup-word' ? 'word' : 'example';
      return json(200, {
        data: {
          url: `https://audio.test/${suffix}-${playbackCount}.mp3`,
          expiresAt,
          durationMs: 600,
        },
      });
    });
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    await userEvent.click(within(ready).getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-1.mp3',
      ]),
    );

    await userEvent.click(within(ready).getByRole('button', { name: 'Play example' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-1.mp3',
        'https://audio.test/example-2.mp3',
      ]),
    );
    expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(2);

    await userEvent.click(within(ready).getByRole('button', { name: 'Close this explanation' }));
    noLayers();

    act(() => runSignOutCleanups());

    lookUp();
    const reopened = await explained();
    await userEvent.click(within(reopened).getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays.at(-1)).toBe('https://audio.test/word-3.mp3'));
    expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(3);
  });
});

describe('saving', () => {
  it('shows the check at once for an explanation already saved', async () => {
    answer('/api/lookups', () => json(200, { data: lookupResult({ savedCardId: 'card-1' }) }));
    renderHost();
    lookUp();

    const ready = await explained();
    const saved = within(ready).getByRole('button', { name: 'Saved to Vocabulary' });
    expect(saved).toHaveAttribute('aria-pressed', 'true');
  });

  it('hands the explanation to the vocabulary’s saver and shows the check when it is saved', async () => {
    const pending = deferred();
    const saver = vi.fn(async () => {
      await pending.promise;
      return 'card-9';
    });
    const remove = provideWordSaver(saver);
    renderHost();
    lookUp();
    const ready = await explained();

    await userEvent.click(within(ready).getByRole('button', { name: 'Add word' }));

    expect(saver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'lookup-1', lemma: 'resilient' }),
    );
    expect(within(ready).getByRole('button', { name: 'Add word' })).toBeDisabled();
    pending.settle(json(200, {}));
    expect(await within(ready).findByRole('button', { name: 'Saved to Vocabulary' })).toBeVisible();
    remove();
  });
});

describe('the Select words helper', () => {
  it('looks up the chosen words of the chosen sentence', async () => {
    renderHost();
    const anchor = document.createElement('button');
    document.body.append(anchor);
    const request: SelectionToolRequest = {
      anchor,
      context: {
        kind: 'article',
        articleId: 'article-1',
        sentences: [
          { index: 0, paragraphIndex: 0, text: 'Moon dust is fine.' },
          { index: 1, paragraphIndex: 0, text: SENTENCE },
        ],
      },
    };

    act(() => currentLookup()?.openSelectionTool(request));

    const tool = screen.getByRole('dialog', { name: 'Select words' });
    await userEvent.selectOptions(within(tool).getByRole('combobox', { name: 'Sentence' }), '1');
    await userEvent.selectOptions(within(tool).getByRole('combobox', { name: 'From' }), '5');
    const to = within(tool).getByRole('combobox', { name: 'To' });
    expect(within(to).getByRole('option', { name: 'is' })).toBeDisabled();
    await userEvent.selectOptions(to, '6');
    await userEvent.click(within(tool).getByRole('button', { name: 'Look up' }));

    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toMatchObject({
      context: { kind: 'article', articleId: 'article-1', firstSentence: 1, lastSentence: 1 },
      selection: { start: 33, end: 49 },
    });
    anchor.remove();
  });

  it('returns focus to the Select words button on Escape or Close, but not on outside click', async () => {
    renderHost(
      <button type="button" aria-label="Select words for lookup">
        Select
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Select words for lookup' });

    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    expect(screen.getByRole('dialog', { name: 'Select words' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    const dialog = screen.getByRole('dialog', { name: 'Select words' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close selection' }));
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    await userEvent.click(screen.getByText('Blank page text'));
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('restores focus to Select words for lookup when submission is rejected client-side or server-side', async () => {
    renderHost(
      <button type="button" aria-label="Select words for lookup">
        Select
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Select words for lookup' });

    // Client-side rejection: more than 8 words selected.
    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    const clientDialog = screen.getByRole('dialog', { name: 'Select words' });
    await userEvent.selectOptions(
      within(clientDialog).getByRole('combobox', { name: 'Sentence' }),
      '1',
    );
    await userEvent.selectOptions(
      within(clientDialog).getByRole('combobox', { name: 'From' }),
      '0',
    );
    await userEvent.selectOptions(within(clientDialog).getByRole('combobox', { name: 'To' }), '9');
    await userEvent.click(within(clientDialog).getByRole('button', { name: 'Look up' }));

    expect(await screen.findByText('Select up to 8 words.')).toBeVisible();
    noLayers();
    expect(document.activeElement).toBe(trigger);

    act(() => dismissToast());

    // Server-side rejection: INVALID_INPUT removes the layer and restores focus.
    answer('/api/lookups', () => json(422, errorBody('INVALID_INPUT')));
    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    const serverDialog = screen.getByRole('dialog', { name: 'Select words' });
    await userEvent.click(within(serverDialog).getByRole('button', { name: 'Look up' }));

    expect(await screen.findByText('Select up to 8 words.')).toBeVisible();
    noLayers();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('focus flow and keyboard navigation', () => {
  it('focuses the top layer when opened from text, keeps focus across loading to ready, and does not steal focus on close', async () => {
    const pending = deferred();
    answer('/api/lookups', () => pending.promise);
    renderHost(<button type="button">Unrelated trigger</button>);
    const unrelated = screen.getByRole('button', { name: 'Unrelated trigger' });

    lookUp();

    const current = layer('resilient');
    expect(current).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(document.activeElement).toBe(current));

    await userEvent.keyboard('{Tab}');
    const closeButton = within(current).getByRole('button', { name: 'Close this explanation' });
    expect(document.activeElement).toBe(closeButton);

    pending.settle(json(201, { data: lookupResult() }));
    await explained();
    expect(document.activeElement).toBe(closeButton);

    await userEvent.keyboard('{Escape}');
    noLayers();
    expect(document.activeElement).not.toBe(unrelated);

    answer('/api/lookups', () => json(201, { data: lookupResult() }));
    lookUp();
    const reopened = await explained();
    expect(document.activeElement).toBe(reopened);
    await userEvent.click(within(reopened).getByRole('button', { name: 'Close this explanation' }));
    noLayers();
    expect(document.activeElement).not.toBe(unrelated);
  });

  it('hands focus from Select words to the lookup layer and returns it on Escape or Close, not on outside click', async () => {
    renderHost(
      <button type="button" aria-label="Select words for lookup">
        Select
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Select words for lookup' });

    const openViaSelectWords = async () => {
      act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
      const dialog = screen.getByRole('dialog', { name: 'Select words' });
      await userEvent.click(within(dialog).getByRole('button', { name: 'Look up' }));
      const ready = await explained();
      expect(document.activeElement).toBe(ready);
      return ready;
    };

    await openViaSelectWords();
    await userEvent.keyboard('{Escape}');
    noLayers();
    expect(document.activeElement).toBe(trigger);

    const second = await openViaSelectWords();
    await userEvent.click(within(second).getByRole('button', { name: 'Close this explanation' }));
    noLayers();
    expect(document.activeElement).toBe(trigger);

    await openViaSelectWords();
    await userEvent.click(screen.getByText('Blank page text'));
    noLayers();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('moves focus through nested layers and restores the root trigger only when opened from Select words', async () => {
    renderHost(
      <button type="button" aria-label="Select words for lookup">
        Select
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'Select words for lookup' });

    act(() => currentLookup()?.openSelectionTool(articleSelectionRequest(trigger)));
    await userEvent.click(
      within(screen.getByRole('dialog', { name: 'Select words' })).getByRole('button', {
        name: 'Look up',
      }),
    );
    const first = await explained('resilient');
    expect(document.activeElement).toBe(first);

    answer('/api/lookups', () => json(201, { data: coating }));
    await userEvent.click(within(first).getByText('coating'));
    const second = await explained('coating');
    expect(document.activeElement).toBe(second);
    expect(first).not.toHaveAttribute('tabindex');

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(first));

    await userEvent.click(within(first).getByText('coating'));
    const secondAgain = await explained('coating');
    expect(document.activeElement).toBe(secondAgain);
    await userEvent.click(
      within(secondAgain).getByRole('button', { name: 'Close this explanation' }),
    );
    await waitFor(() => expect(document.activeElement).toBe(first));

    await userEvent.keyboard('{Escape}');
    noLayers();
    expect(document.activeElement).toBe(trigger);

    answer('/api/lookups', () => json(201, { data: lookupResult() }));
    lookUp();
    const fromText = await explained('resilient');
    expect(document.activeElement).toBe(fromText);
    answer('/api/lookups', () => json(201, { data: coating }));
    await userEvent.click(within(fromText).getByText('coating'));
    const nestedFromText = await explained('coating');
    expect(document.activeElement).toBe(nestedFromText);

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(fromText));

    await userEvent.keyboard('{Escape}');
    noLayers();
    expect(document.activeElement).not.toBe(trigger);
  });

  it('switches examples with ArrowRight and ArrowLeft without wrapping, and respects popovers, modals and modifiers', async () => {
    renderHost();
    lookUp();
    const ready = await explained();
    expect(within(ready).getByText('1 / 2')).toBeVisible();

    await userEvent.keyboard('{ArrowLeft}');
    expect(within(ready).getByText('1 / 2')).toBeVisible();
    expect(screen.queryByText(/Example \d of 2/)).toBeNull();

    await userEvent.keyboard('{ArrowRight}');
    expect(within(ready).getByText('2 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(SECOND_EXAMPLE);
    expect(await screen.findByText('Example 2 of 2')).toBeVisible();

    act(() => dismissToast());
    await userEvent.keyboard('{ArrowRight}');
    expect(within(ready).getByText('2 / 2')).toBeVisible();
    expect(screen.queryByText(/Example \d of 2/)).toBeNull();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', ctrlKey: true, bubbles: true }),
      );
    });
    expect(within(ready).getByText('2 / 2')).toBeVisible();

    await userEvent.keyboard('{ArrowLeft}');
    expect(within(ready).getByText('1 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(FIRST_EXAMPLE);
    expect(await screen.findByText('Example 1 of 2')).toBeVisible();

    const layerSelectButton = within(ready).getByRole('button', {
      name: 'Select words for lookup',
    });
    await userEvent.click(layerSelectButton);
    expect(screen.getByRole('dialog', { name: 'Select words' })).toBeVisible();
    await userEvent.keyboard('{ArrowRight}');
    expect(within(ready).getByText('1 / 2')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Select words' })).toBeNull();
    expect(document.activeElement).toBe(layerSelectButton);
    expect(layer('resilient')).toBeVisible();

    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-label', 'Test modal');
    document.body.append(dialog);
    try {
      dialog.showModal();
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
        );
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      expect(within(ready).getByText('1 / 2')).toBeVisible();
      expect(layer('resilient')).toBeVisible();
    } finally {
      dialog.close();
      dialog.remove();
    }
  });

  it('does not intercept ArrowRight or ArrowLeft when focus is on a range slider', async () => {
    renderHost(
      <input type="range" aria-label="Article progress" min={0} max={2} defaultValue={0} />,
    );
    lookUp();
    const ready = await explained();
    expect(within(ready).getByText('1 / 2')).toBeVisible();

    const slider = screen.getByRole('slider', { name: 'Article progress' });
    slider.focus();
    const rightEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    slider.dispatchEvent(rightEvent);
    expect(rightEvent.defaultPrevented).toBe(false);
    expect(within(ready).getByText('1 / 2')).toBeVisible();

    const leftEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      bubbles: true,
      cancelable: true,
    });
    slider.dispatchEvent(leftEvent);
    expect(leftEvent.defaultPrevented).toBe(false);
    expect(within(ready).getByText('1 / 2')).toBeVisible();
  });
});

const READER_SENTENCES = [{ index: 0, paragraphIndex: 0, text: SENTENCE }];

function renderReaderHost(): HTMLElement {
  renderHost(
    <ReaderText
      articleId="article-1"
      sentences={READER_SENTENCES}
      active={null}
      playing={false}
      onPlaySentence={vi.fn()}
    />,
  );
  return document.querySelector('[data-lookup-text]') as HTMLElement;
}

describe('lingering text selection after drag lookup', () => {
  it('stays closed when Close is clicked while the article selection remains', async () => {
    const articleText = renderReaderHost();

    dragSelectWords(articleText, 'resilient', 'enough');
    const ready = await explained('resilient');
    expect(sent).toHaveLength(1);

    await userEvent.click(within(ready).getByRole('button', { name: 'Close this explanation' }));
    await waitSelectionTurn();

    noLayers();
    expect(sent).toHaveLength(1);
  });

  it('keeps the selected example when Next and Previous example are clicked while the article selection remains', async () => {
    const articleText = renderReaderHost();

    dragSelectWords(articleText, 'resilient', 'enough');
    const ready = await explained('resilient');
    expect(within(ready).getByText('1 / 2')).toBeVisible();
    expect(sent).toHaveLength(1);

    await userEvent.click(within(ready).getByRole('button', { name: 'Next example' }));
    await waitSelectionTurn();

    expect(within(ready).getByText('2 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(SECOND_EXAMPLE);
    expect(sent).toHaveLength(1);

    await userEvent.click(within(ready).getByRole('button', { name: 'Previous example' }));
    await waitSelectionTurn();

    expect(within(ready).getByText('1 / 2')).toBeVisible();
    expect(shownExample(ready)).toBe(FIRST_EXAMPLE);
    expect(sent).toHaveLength(1);
  });

  it('keeps a nested explanation steady and closed when its buttons are clicked while the example selection remains', async () => {
    renderHost();
    lookUp();
    const parent = await explained('resilient');
    answer('/api/lookups', () => json(201, { data: coating }));

    dragSelectWords(parent, 'new', 'coating');
    const nested = await explained('coating');
    expect(sent).toHaveLength(2);

    await userEvent.click(within(nested).getByRole('button', { name: 'Next example' }));
    await waitSelectionTurn();

    expect(screen.getAllByRole('region', { name: /^Explanation/ })).toHaveLength(2);
    expect(within(nested).getByText('2 / 2')).toBeVisible();
    expect(shownExample(nested)).toBe(SECOND_EXAMPLE);
    expect(sent).toHaveLength(2);

    await userEvent.click(within(nested).getByRole('button', { name: 'Close this explanation' }));
    await waitSelectionTurn();

    expect(screen.getAllByRole('region', { name: /^Explanation/ })).toHaveLength(1);
    expect(layer('resilient')).not.toHaveAttribute('inert');
    expect(sent).toHaveLength(2);
  });

  it('does not re-trigger lookup when Add word, Play word, or Refresh this example is clicked while the selection remains', async () => {
    const saver = vi.fn(async () => 'card-9');
    const remove = provideWordSaver(saver);
    try {
      const refreshedText = 'A resilient team keeps working when the weather turns bad.';
      answer('/api/media/playback', () =>
        json(200, {
          data: {
            url: 'https://audio.test/word.mp3',
            expiresAt: '2026-11-23T10:10:00.000Z',
            durationMs: 600,
          },
        }),
      );
      answer('refresh', () =>
        json(200, {
          data: { id: 'example-3', position: 0, text: refreshedText, targetRanges: [[2, 11]] },
        }),
      );
      const articleText = renderReaderHost();

      dragSelectWords(articleText, 'resilient', 'enough');
      const ready = await explained('resilient');
      expect(sent.filter((request) => request.path === '/api/lookups')).toHaveLength(1);

      await userEvent.click(within(ready).getByRole('button', { name: 'Play word' }));
      await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word.mp3']));
      await waitSelectionTurn();
      expect(sent.filter((request) => request.path === '/api/lookups')).toHaveLength(1);

      await userEvent.click(within(ready).getByRole('button', { name: 'Refresh this example' }));
      await waitFor(() => expect(shownExample(ready)).toBe(refreshedText));
      await waitSelectionTurn();
      expect(sent.filter((request) => request.path === '/api/lookups')).toHaveLength(1);

      await userEvent.click(within(ready).getByRole('button', { name: 'Add word' }));
      expect(
        await within(ready).findByRole('button', { name: 'Saved to Vocabulary' }),
      ).toBeVisible();
      await waitSelectionTurn();
      expect(saver).toHaveBeenCalledTimes(1);
      expect(sent.filter((request) => request.path === '/api/lookups')).toHaveLength(1);
    } finally {
      remove();
    }
  });

  it('closes when blank space outside the popover is clicked and does not reopen', async () => {
    const articleText = renderReaderHost();

    dragSelectWords(articleText, 'resilient', 'enough');
    await explained('resilient');
    expect(sent).toHaveLength(1);

    await userEvent.click(screen.getByText('Blank page text'));
    await waitSelectionTurn();

    noLayers();
    expect(sent).toHaveLength(1);
  });

  it('looks up again when the selection range is adjusted and released', async () => {
    const articleText = renderReaderHost();

    dragSelectWords(articleText, 'resilient', 'enough');
    await explained('resilient');
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ selection: { start: 33, end: 49 } });

    answer('/api/lookups', () => json(201, { data: coating }));
    dragSelectWords(articleText, 'resilient', 'keep');
    await explained('coating');
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toMatchObject({ selection: { start: 33, end: 57 } });
  });

  it('looks up a single tapped word normally after closing a drag-lookup explanation', async () => {
    const articleText = renderReaderHost();

    dragSelectWords(articleText, 'resilient', 'enough');
    const ready = await explained('resilient');
    await userEvent.click(within(ready).getByRole('button', { name: 'Close this explanation' }));
    await waitSelectionTurn();
    noLayers();

    answer('/api/lookups', () => json(201, { data: coating }));
    await userEvent.click(within(articleText).getByText('equipment'));
    await explained('coating');
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toMatchObject({ selection: { start: 15, end: 24 } });
  });
});

describe('floating stack coordination with grammar card', () => {
  it('renders inside FloatingCard, closes grammar card on root lookup, stacks nested lookup above grammar card, and clears lookup count on unmount', async () => {
    const onCloseGrammar = vi.fn();
    const offClose = onCloseGrammarCard(onCloseGrammar);
    try {
      const mounted = renderHost();

      setGrammarOpen(true);
      lookUp();
      const root = await explained();
      expect(root.querySelector('[data-floating-body]')).not.toBeNull();
      expect(onCloseGrammar).toHaveBeenCalledTimes(1);
      expect(getLookupCount()).toBe(1);

      act(() => closeAllLayers());
      expect(getLookupCount()).toBe(0);

      // Nested lookup from an open grammar card stacks without closing it.
      setGrammarOpen(true);
      act(() => currentLookup()?.lookUp(wordTarget(), true));
      const stacked = await explained();
      expect(onCloseGrammar).toHaveBeenCalledTimes(1);
      expect(getLookupCount()).toBe(1);

      await userEvent.click(
        within(stacked).getByRole('button', { name: 'Close this explanation' }),
      );
      noLayers();
      expect(getLookupCount()).toBe(0);

      // Unmounting LookupHost clears open layers and resets lookupCount.
      act(() => currentLookup()?.lookUp(wordTarget(), true));
      await explained();
      expect(getLookupCount()).toBe(1);

      mounted.unmount();
      expect(getLookupCount()).toBe(0);
    } finally {
      setGrammarOpen(false);
      offClose();
    }
  });
});
