// The Vocabulary screen (.docs/design/screens.md, Vocabulary, screens 30–41, 60 and 65–68)
// against stand-ins for the vocabulary and review counts endpoints: the cards with their progress,
// the count and the mode buttons; the tab, search, round filters and sort with the requests they
// send; the empty, failed and unanswered lists; selection mode, a long press, the 100-word limit
// and batch delete with its confirmation, a changed selection and a failure; a swipe uncovering
// Delete, and deleting one word that fails or was already gone; opening a card; and coming back to
// the list or starting it over.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import { returnToVocabulary } from '../../../lib/ui/vocabulary-return.ts';
import {
  cardItem,
  errorBody,
  freshVocabulary,
  json,
  listAnswer,
  renderWithCache,
  standIn,
  type Route,
  type SentRequest,
} from './testing.tsx';
import { VocabularyScreen } from './vocabulary-screen.tsx';
import { useVocabularyStore } from './vocabulary-store.ts';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/vocabulary',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');

const PAST = '2026-01-01T00:00:00.000Z';

beforeAll(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  freshVocabulary();
  fetchMock.mockReset();
  router.push.mockReset();
});

afterEach(() => {
  act(() => dismissToast());
  cleanup();
});

const isList = (request: SentRequest) =>
  request.method === 'GET' && request.path === '/api/vocabulary';

function listRoute(answer: (request: SentRequest) => Response | Promise<Response>): Route {
  return (request) => (isList(request) ? answer(request) : undefined);
}

const lists = (sent: SentRequest[]) => sent.filter(isList);

async function openScreen(...routes: Route[]) {
  const sent = standIn(fetchMock, ...routes);
  renderWithCache(<VocabularyScreen />);
  await waitFor(() => expect(lists(sent).length).toBeGreaterThan(0));
  return sent;
}

const three = [cardItem(1), cardItem(2), cardItem(3)];

const noResponse = () => Promise.reject(new TypeError('Failed to fetch'));

async function card(lemma: string) {
  const title = await screen.findByRole('button', { name: lemma });
  return title.closest('article') as HTMLElement;
}

function deleteButtonOf(word: HTMLElement) {
  return word.querySelector('[data-swipe-delete]') as HTMLElement;
}

function pointer(target: Element, type: string, x: number, y = 100) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      button: 0,
      pointerType: 'touch',
    }),
  );
}

/** Drags across the card from x 300 to `to` and lets go, then waits out the quiet time. */
async function swipe(word: HTMLElement, to: number) {
  pointer(word, 'pointerdown', 300);
  pointer(word, 'pointermove', 285);
  pointer(word, 'pointermove', to);
  pointer(word, 'pointerup', to);
  await new Promise((resolve) => setTimeout(resolve, 550));
}

/** The Retry button of the notice that says deleting failed, once that notice shows. */
async function deleteFailedRetry() {
  const notice = await screen.findByText("Couldn't delete. Try again.");
  const toast = notice.closest('[role="status"]') as HTMLElement;
  return within(toast).getByRole('button', { name: 'Retry' });
}

describe('the list', () => {
  it('shows the cards with their progress, the count and the review counts', async () => {
    await openScreen(
      listRoute(() =>
        listAnswer([
          cardItem(1, {
            lemma: 'allocate',
            pos: 'verb',
            meaningZh: '分配；划拨',
            progress: {
              speak: { round: 0, dueAt: null },
              spell: { round: 2, dueAt: PAST },
              translate: { round: 7, dueAt: null },
            },
          }),
          cardItem(2),
        ]),
      ),
    );

    const allocate = await card('allocate');
    expect(screen.getByText('2 words')).toBeVisible();
    expect(screen.getByText('verb · 分配；划拨')).toBeVisible();
    expect(within(allocate).getByRole('group', { name: 'Speak, Round 1, —' })).toBeVisible();
    expect(within(allocate).getByRole('group', { name: 'Spell, Round 3, Due' })).toBeVisible();
    expect(within(allocate).getByRole('group', { name: 'Translate, Complete, —' })).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Speak, 2 due, 3 new' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Spell, 3 due, 2 new' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Translate, 2 due, 2 new' })).toBeEnabled();
    expect(screen.getByText('All loaded')).toBeVisible();
  });

  it('opens Speak review from the Speak mode button', async () => {
    await openScreen(listRoute(() => listAnswer(three)));

    await userEvent.click(await screen.findByRole('button', { name: 'Speak, 2 due, 3 new' }));

    expect(router.push).toHaveBeenCalledWith('/review/speak');
  });

  it('sends the tab, the search, a round filter and the sort, each from the first batch', async () => {
    const sent = await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });

    await userEvent.click(screen.getByRole('tab', { name: 'Ongoing' }));
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('ongoing'));

    await userEvent.fill(
      screen.getByRole('textbox', { name: 'Search words, examples, 中文' }),
      ' run ',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('q')).toBe('run'));

    await userEvent.click(screen.getByRole('button', { name: 'Filter Spell round' }));
    const filter = screen.getByRole('dialog', { name: 'Filter Spell round' });
    await userEvent.click(within(filter).getByRole('checkbox', { name: 'Complete' }));
    await userEvent.click(within(filter).getByRole('checkbox', { name: 'Round 3' }));
    await userEvent.click(within(filter).getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(lists(sent).at(-1)?.params.getAll('rounds.spell')).toEqual(['3', 'complete']),
    );
    expect(
      screen.getByRole('button', { name: 'Filter Spell round, Round 3, Complete' }),
    ).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Sort by Word, ascending' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Translate next' }));
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('sort')).toBe('translateNext'));
    expect(lists(sent).every((request) => !request.params.has('cursor'))).toBe(true);
  });

  it('says the vocabulary is empty, or that nothing matches the tab or search', async () => {
    await openScreen(listRoute(() => listAnswer([])));
    expect(
      await screen.findByText('No words yet. Select a word while reading to look it up.'),
    ).toBeVisible();
    expect(screen.getByText('0 words')).toBeVisible();

    await userEvent.click(screen.getByRole('tab', { name: 'Archived' }));
    expect(await screen.findByText('No words match.')).toBeVisible();
  });

  it('shows a failed first batch with Retry and no count, and loads again', async () => {
    let fail = true;
    await openScreen(
      listRoute(() => (fail ? json(503, errorBody('UNAVAILABLE', true)) : listAnswer(three))),
    );

    expect(await screen.findByText("Couldn't load words.")).toBeVisible();
    expect(screen.queryByText(/\d words?$/)).toBeNull();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'word01' })).toBeVisible();
  });

  it('shows a first batch that got no response with Retry, and loads again', async () => {
    let offline = true;
    await openScreen(listRoute(() => (offline ? noResponse() : listAnswer(three))));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load words.Retry");
    expect(screen.queryByText(/\d words?$/)).toBeNull();
    offline = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'word01' })).toBeVisible();
  });

  it('keeps the loaded cards when the next batch fails, with Retry where Load more was', async () => {
    await openScreen(
      listRoute((request) =>
        request.params.has('cursor')
          ? json(500, errorBody('INTERNAL', true))
          : listAnswer(three, 'next', 5),
      ),
    );
    await screen.findByRole('button', { name: 'word01' });

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await screen.findByText("Couldn't load more words.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'word03' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  it('opens a card’s details from its lemma', async () => {
    await openScreen(listRoute(() => listAnswer(three)));

    await userEvent.click(await screen.findByRole('button', { name: 'word02' }));

    expect(router.push).toHaveBeenCalledWith('/vocabulary/card-2');
  });
});

describe('coming back', () => {
  it('keeps the search and sort and puts the focus back on the card that was opened', async () => {
    useVocabularyStore.setState({
      query: { ...useVocabularyStore.getState().query, q: 'run', sort: 'spellRound' },
    });
    returnToVocabulary('[data-card-id="card-2"] [data-card-title]');

    const sent = await openScreen(listRoute(() => listAnswer(three)));

    await waitFor(() => expect(screen.getByRole('button', { name: 'word02' })).toHaveFocus());
    expect(lists(sent).every((request) => request.params.get('q') === 'run')).toBe(true);
    expect(lists(sent).every((request) => request.params.get('sort') === 'spellRound')).toBe(true);
  });

  it('starts over any other way, keeping only the tab and the round filters', async () => {
    const query = useVocabularyStore.getState().query;
    useVocabularyStore.setState({
      query: {
        ...query,
        state: 'new',
        q: 'run',
        sort: 'spellRound',
        direction: 'desc',
        rounds: { ...query.rounds, spell: ['2'] },
      },
    });

    const sent = await openScreen(listRoute(() => listAnswer(three)));

    await waitFor(() => expect(lists(sent).at(-1)?.params.get('sort')).toBe('word'));
    const params = lists(sent).at(-1)!.params;
    expect(params.get('q')).toBeNull();
    expect(params.get('direction')).toBe('asc');
    expect(params.get('state')).toBe('new');
    expect(params.getAll('rounds.spell')).toEqual(['2']);
  });
});

describe('selection mode', () => {
  it('chooses cards and the loaded ones, and deletes them after the confirmation', async () => {
    const sent = await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.path === '/api/vocabulary/bulk-delete' ? json(204) : undefined),
    );
    await screen.findByRole('button', { name: 'word01' });

    await userEvent.click(screen.getByRole('button', { name: 'Select words' }));
    expect(screen.getByRole('button', { name: 'Speak, 2 due, 3 new' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Spell, 3 due, 2 new' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'word01' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select word03' }));
    expect(screen.getByText('2 selected')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Delete 2 selected words' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete 2 words?' });
    expect(
      within(dialog).getByText('word01, word03. Review progress will also be deleted.'),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('2 words deleted.')).toBeVisible();
    const deletion = sent.find((request) => request.path === '/api/vocabulary/bulk-delete');
    expect(deletion?.body).toEqual({ operationId: expect.any(String), ids: ['card-1', 'card-3'] });
    expect(screen.queryByRole('button', { name: 'word01' })).toBeNull();
    expect(screen.getByText('1 word')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Selected words' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'word02' })).toHaveFocus());
  });

  it('names three words and how many more in the confirmation', async () => {
    const five = [1, 2, 3, 4, 5].map((index) => cardItem(index));
    await openScreen(listRoute(() => listAnswer(five)));
    await screen.findByRole('button', { name: 'word01' });

    await userEvent.click(screen.getByRole('button', { name: 'Select words' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select loaded words' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete 5 selected words' }));

    expect(
      screen.getByText('word01, word02, word03 +2. Review progress will also be deleted.'),
    ).toBeVisible();
  });

  it('refuses to choose more than 100 words', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });
    act(() =>
      useVocabularyStore.setState({
        selecting: true,
        selected: Array.from({ length: 99 }, (_, index) => `other-${index}`),
      }),
    );

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select loaded words' }));

    expect(await screen.findByText('Select up to 100 words at a time.')).toBeVisible();
    expect(screen.getByText('99 selected')).toBeVisible();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select word01' }));
    expect(screen.getByText('100 selected')).toBeVisible();
  });

  it('starts with a long press on a card', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    const word = await card('word02');

    pointer(word, 'pointerdown', 100);
    await new Promise((resolve) => setTimeout(resolve, 600));
    pointer(word, 'pointerup', 100);

    expect(await screen.findByText('1 word selected.')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Select word02' })).toBeChecked();
    expect(screen.getByText('1 selected')).toBeVisible();
  });

  it('takes out the words that are gone and keeps the rest chosen when the selection changed', async () => {
    await openScreen(
      listRoute(() => listAnswer(three)),
      (request) =>
        request.path === '/api/vocabulary/bulk-delete'
          ? json(409, errorBody('SELECTION_CHANGED', false, { missingIds: ['card-1'] }))
          : undefined,
    );
    await screen.findByRole('button', { name: 'word01' });
    await userEvent.click(screen.getByRole('button', { name: 'Select words' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select word01' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select word02' }));

    await userEvent.click(screen.getByRole('button', { name: 'Delete 2 selected words' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('Some words changed. Check your selection.')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'word01' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select word02' })).toBeChecked();
    expect(screen.getByText('1 selected')).toBeVisible();
  });

  it('keeps the selection when deleting fails, and Retry sends the same operation', async () => {
    let fail = true;
    const sent = await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => {
        if (request.path !== '/api/vocabulary/bulk-delete') {
          return undefined;
        }
        return fail ? json(503, errorBody('UNAVAILABLE', true)) : json(204);
      },
    );
    await screen.findByRole('button', { name: 'word01' });
    await userEvent.click(screen.getByRole('button', { name: 'Select words' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select loaded words' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete 3 selected words' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText("Couldn't delete. Try again.")).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('3 selected')).toBeVisible();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('3 words deleted.')).toBeVisible();
    const deletions = sent.filter((request) => request.path === '/api/vocabulary/bulk-delete');
    expect(deletions).toHaveLength(2);
    expect(deletions[1].body).toEqual(deletions[0].body);
  });
});

describe('a swipe', () => {
  it('uncovers Delete, which deletes the one word after the confirmation', async () => {
    const sent = await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.method === 'DELETE' ? json(204) : undefined),
    );
    const word = await card('word02');
    expect(deleteButtonOf(word)).toHaveAttribute('inert');

    await swipe(word, 220);

    await waitFor(() => expect(deleteButtonOf(word)).not.toHaveAttribute('inert'));
    await userEvent.click(within(word).getByRole('button', { name: 'Delete word02' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete word?' });
    expect(within(dialog).getByText('word02. Review progress will also be deleted.')).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('1 word deleted.')).toBeVisible();
    const deletion = sent.find((request) => request.method === 'DELETE');
    expect(deletion?.path).toBe('/api/vocabulary/card-2');
    expect(deletion?.body).toEqual({ operationId: expect.any(String) });
    await waitFor(() => expect(screen.getByRole('button', { name: 'word03' })).toHaveFocus());
  });

  it('springs back when let go before 35 pixels, and a press then covers an open one', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    const word = await card('word02');

    await swipe(word, 275);
    expect(deleteButtonOf(word)).toHaveAttribute('inert');

    await swipe(word, 200);
    await waitFor(() => expect(deleteButtonOf(word)).not.toHaveAttribute('inert'));
    await userEvent.click(screen.getByRole('button', { name: 'word01' }));
    await waitFor(() => expect(deleteButtonOf(word)).toHaveAttribute('inert'));
    expect(router.push).not.toHaveBeenCalled();
  });

  it('keeps the word when deleting fails or gets no response, and Retry sends the same operation', async () => {
    const answers = [() => json(503, errorBody('UNAVAILABLE', true)), noResponse, () => json(204)];
    const sent = await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.method === 'DELETE' ? answers.shift()?.() : undefined),
    );
    const deletions = () => sent.filter((request) => request.method === 'DELETE');
    const word = await card('word02');
    await swipe(word, 200);
    await userEvent.click(await within(word).findByRole('button', { name: 'Delete word02' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const retry = await deleteFailedRetry();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'word02' })).toBeVisible();
    expect(screen.getByText('3 words')).toBeVisible();
    await userEvent.click(retry);

    await waitFor(() => expect(deletions()).toHaveLength(2));
    const retryAgain = await deleteFailedRetry();
    expect(screen.getByRole('button', { name: 'word02' })).toBeVisible();
    await userEvent.click(retryAgain);

    expect(await screen.findByText('1 word deleted.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'word02' })).toBeNull();
    expect(deletions()).toHaveLength(3);
    expect(deletions()[1].body).toEqual(deletions()[0].body);
    expect(deletions()[2].body).toEqual(deletions()[0].body);
  });

  it('treats a word already deleted elsewhere as deleted, without a notice', async () => {
    await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.method === 'DELETE' ? json(404, errorBody('NOT_FOUND')) : undefined),
    );
    const word = await card('word01');
    await swipe(word, 200);

    await userEvent.click(await within(word).findByRole('button', { name: 'Delete word01' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'word01' })).toBeNull());
    expect(screen.queryByText('1 word deleted.')).toBeNull();
  });
});

describe('keyboard and pointer interactions', () => {
  it('navigates Word state tabs with roving tabIndex, ArrowRight, ArrowLeft, Home and End', async () => {
    const sent = await openScreen(listRoute(() => listAnswer(three)));
    const tablist = screen.getByRole('tablist', { name: 'Word state' });
    const all = within(tablist).getByRole('tab', { name: 'All' });
    const fresh = within(tablist).getByRole('tab', { name: 'New' });
    const ongoing = within(tablist).getByRole('tab', { name: 'Ongoing' });
    const archived = within(tablist).getByRole('tab', { name: 'Archived' });

    expect(all).toHaveAttribute('aria-selected', 'true');
    expect(all).toHaveAttribute('tabindex', '0');
    expect(fresh).toHaveAttribute('tabindex', '-1');
    expect(ongoing).toHaveAttribute('tabindex', '-1');
    expect(archived).toHaveAttribute('tabindex', '-1');

    all.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(fresh).toHaveFocus();
    expect(fresh).toHaveAttribute('aria-selected', 'true');
    expect(fresh).toHaveAttribute('tabindex', '0');
    expect(all).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('new'));

    await userEvent.keyboard('{End}');
    expect(archived).toHaveFocus();
    expect(archived).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('archived'));

    await userEvent.keyboard('{ArrowRight}');
    expect(all).toHaveFocus();
    expect(all).toHaveAttribute('aria-selected', 'true');
    expect(useVocabularyStore.getState().query.state).toBe('all');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBeNull());

    await userEvent.keyboard('{ArrowLeft}');
    expect(archived).toHaveFocus();
    expect(archived).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('archived'));

    await userEvent.keyboard('{Home}');
    expect(all).toHaveFocus();
    expect(all).toHaveAttribute('aria-selected', 'true');
    expect(useVocabularyStore.getState().query.state).toBe('all');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBeNull());

    // Pressing Home while already on All or End while already on Archived does not refetch.
    const countOnAll = lists(sent).length;
    await userEvent.keyboard('{Home}');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lists(sent)).toHaveLength(countOnAll);

    await userEvent.keyboard('{End}');
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('archived'));
    const countOnArchived = lists(sent).length;
    await userEvent.keyboard('{End}');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lists(sent)).toHaveLength(countOnArchived);
  });

  it('gives cards a pointer cursor and opens Delete word? on Delete or Backspace from a focused title', async () => {
    await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.method === 'DELETE' ? json(204) : undefined),
    );
    const word = await card('word02');
    expect(word.className).toContain('cursor-pointer');

    const title = screen.getByRole('button', { name: 'word02' });
    title.focus();
    await userEvent.keyboard('{Delete}');
    const dialog = screen.getByRole('dialog', { name: 'Delete word?' });
    expect(within(dialog).getByText('word02. Review progress will also be deleted.')).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(title).toHaveFocus();

    await userEvent.keyboard('{Backspace}');
    const secondDialog = screen.getByRole('dialog', { name: 'Delete word?' });
    await userEvent.click(within(secondDialog).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('1 word deleted.')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'word03' })).toHaveFocus());
  });

  it('suppresses card title Delete and Backspace in selection mode or when a popover is open', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    const title = await screen.findByRole('button', { name: 'word01' });

    await userEvent.click(screen.getByRole('button', { name: 'Select words' }));
    title.focus();
    const deleteInSelect = new KeyboardEvent('keydown', {
      key: 'Delete',
      bubbles: true,
      cancelable: true,
    });
    const backspaceInSelect = new KeyboardEvent('keydown', {
      key: 'Backspace',
      bubbles: true,
      cancelable: true,
    });
    title.dispatchEvent(deleteInSelect);
    title.dispatchEvent(backspaceInSelect);
    expect(deleteInSelect.defaultPrevented).toBe(false);
    expect(backspaceInSelect.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Delete word?' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Finish selecting' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sort by Word, ascending' }));
    expect(screen.getByRole('dialog', { name: 'Sort' })).toBeVisible();
    title.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
    );
    title.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
    );
    expect(screen.queryByRole('dialog', { name: 'Delete word?' })).toBeNull();
  });

  it('focuses search on / and blurs it on Escape while suppressing shortcuts while typing', async () => {
    const sent = await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });
    const search = screen.getByRole('textbox', { name: 'Search words, examples, 中文' });
    const beforeTyping = lists(sent).length;

    await userEvent.keyboard('/');
    expect(search).toHaveFocus();

    // Shortcuts typed inside the search box stay literal input and do not trigger page actions.
    await userEvent.keyboard('2rsfx');
    expect(search).toHaveValue('2rsfx');
    expect(useVocabularyStore.getState().query.state).toBe('all');
    expect(useVocabularyStore.getState().selecting).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();
    expect(lists(sent)).toHaveLength(beforeTyping);

    await userEvent.keyboard('{Escape}');
    expect(search).not.toHaveFocus();
  });

  it('switches Word state tabs directly with 1 to 4', async () => {
    const sent = await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });
    const tablist = screen.getByRole('tablist', { name: 'Word state' });

    await userEvent.keyboard('2');
    expect(within(tablist).getByRole('tab', { name: 'New' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('new'));

    await userEvent.keyboard('3');
    expect(within(tablist).getByRole('tab', { name: 'Ongoing' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('ongoing'));

    await userEvent.keyboard('4');
    expect(within(tablist).getByRole('tab', { name: 'Archived' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBe('archived'));

    // Pressing the active tab number again does not refetch.
    const countOnArchived = lists(sent).length;
    await userEvent.keyboard('4');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lists(sent)).toHaveLength(countOnArchived);

    await userEvent.keyboard('1');
    expect(within(tablist).getByRole('tab', { name: 'All' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(lists(sent).at(-1)?.params.get('state')).toBeNull());
  });

  it('focuses review mode buttons on r, navigates with ArrowLeft/ArrowRight, and opens review on Enter', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    const speak = await screen.findByRole('button', { name: 'Speak, 2 due, 3 new' });
    const spell = screen.getByRole('button', { name: 'Spell, 3 due, 2 new' });
    const translate = screen.getByRole('button', { name: 'Translate, 2 due, 2 new' });

    await userEvent.keyboard('r');
    expect(speak).toHaveFocus();

    // Clamps at the start of the group.
    await userEvent.keyboard('{ArrowLeft}');
    expect(speak).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(spell).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(translate).toHaveFocus();

    // Clamps at the end of the group.
    await userEvent.keyboard('{ArrowRight}');
    expect(translate).toHaveFocus();

    await userEvent.keyboard('{ArrowLeft}');
    expect(spell).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    expect(router.push).toHaveBeenCalledWith('/review/spell');
  });

  it('focuses filter and sort bar on f, navigates across all four triggers, and opens Sort directly on s', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });

    const speakFilter = screen.getByRole('button', { name: 'Filter Speak round' });
    const spellFilter = screen.getByRole('button', { name: 'Filter Spell round' });
    const translateFilter = screen.getByRole('button', { name: 'Filter Translate round' });
    const sortButton = screen.getByRole('button', { name: 'Sort by Word, ascending' });

    await userEvent.keyboard('f');
    expect(speakFilter).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(spellFilter).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(translateFilter).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    expect(sortButton).toHaveFocus();

    await userEvent.keyboard('{ArrowLeft}');
    expect(translateFilter).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Filter Translate round' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Filter Translate round' })).toBeNull();
    expect(translateFilter).toHaveFocus();

    await userEvent.keyboard('s');
    expect(await screen.findByRole('dialog', { name: 'Sort' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();
    expect(sortButton).toHaveFocus();
  });

  it('navigates word cards with ArrowDown, ArrowUp, j and k and opens details on Enter or Space', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    const title1 = await screen.findByRole('button', { name: 'word01' });
    const title2 = screen.getByRole('button', { name: 'word02' });
    const title3 = screen.getByRole('button', { name: 'word03' });

    await userEvent.keyboard('{ArrowDown}');
    expect(title1).toHaveFocus();

    await userEvent.keyboard('j');
    expect(title2).toHaveFocus();

    await userEvent.keyboard('{ArrowDown}');
    expect(title3).toHaveFocus();

    // Clamps at the bottom card.
    await userEvent.keyboard('j');
    expect(title3).toHaveFocus();

    await userEvent.keyboard('k');
    expect(title2).toHaveFocus();

    await userEvent.keyboard('{ArrowUp}');
    expect(title1).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    expect(router.push).toHaveBeenCalledWith('/vocabulary/card-1');

    router.push.mockClear();
    await userEvent.keyboard('j');
    expect(title2).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(router.push).toHaveBeenCalledWith('/vocabulary/card-2');
  });

  it('handles x, Enter, Space, a, Delete/Backspace and Escape across selection mode', async () => {
    const sent = await openScreen(
      listRoute(() => listAnswer(three)),
      (request) => (request.path === '/api/vocabulary/bulk-delete' ? json(204) : undefined),
    );
    const title2 = await screen.findByRole('button', { name: 'word02' });

    // Entering select mode with x from a focused card selects it and moves focus to its checkbox.
    title2.focus();
    await userEvent.keyboard('x');
    const box2 = await screen.findByRole('checkbox', { name: 'Select word02' });
    expect(box2).toBeChecked();
    await waitFor(() => expect(box2).toHaveFocus());
    expect(screen.getByText('1 selected')).toBeVisible();

    // Review mode shortcut `r` is ignored while review mode buttons are disabled in select mode.
    await userEvent.keyboard('r');
    expect(box2).toHaveFocus();

    // ArrowDown / j / ArrowUp / k move across card checkboxes in select mode.
    await userEvent.keyboard('{ArrowDown}');
    const box3 = screen.getByRole('checkbox', { name: 'Select word03' });
    expect(box3).toHaveFocus();

    // Enter toggles the focused card checkbox; auto-repeated Enter does not toggle it again.
    await userEvent.keyboard('{Enter}');
    expect(box3).toBeChecked();
    expect(screen.getByText('2 selected')).toBeVisible();

    fireEvent.keyDown(box3, { key: 'Enter', repeat: true });
    expect(box3).toBeChecked();
    expect(screen.getByText('2 selected')).toBeVisible();

    // x toggles the focused card checkbox off, and Space toggles it back on.
    await userEvent.keyboard('x');
    expect(box3).not.toBeChecked();
    expect(screen.getByText('1 selected')).toBeVisible();

    await userEvent.keyboard(' ');
    expect(box3).toBeChecked();
    expect(screen.getByText('2 selected')).toBeVisible();

    // a toggles Loaded select-all and unselect-all.
    await userEvent.keyboard('a');
    expect(screen.getByText('3 selected')).toBeVisible();
    await userEvent.keyboard('a');
    expect(screen.getByText('0 selected')).toBeVisible();

    // Selecting two cards and pressing Delete opens batch delete confirmation; Cancel restores focus.
    await userEvent.keyboard('k');
    expect(box2).toHaveFocus();
    await userEvent.keyboard('x');
    await userEvent.keyboard('j');
    await userEvent.keyboard('x');
    expect(screen.getByText('2 selected')).toBeVisible();

    await userEvent.keyboard('{Delete}');
    const cancelDialog = screen.getByRole('dialog', { name: 'Delete 2 words?' });
    expect(cancelDialog).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Delete 2 words?' })).toBeNull();
    // Escaping the confirmation dialog keeps selection mode active.
    expect(screen.getByRole('region', { name: 'Selected words' })).toBeVisible();

    // Backspace also opens batch delete confirmation and confirming deletes the selected words.
    await userEvent.keyboard('{Backspace}');
    const confirmDialog = screen.getByRole('dialog', { name: 'Delete 2 words?' });
    await userEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('2 words deleted.')).toBeVisible();
    expect(sent.find((request) => request.path === '/api/vocabulary/bulk-delete')?.body).toEqual({
      operationId: expect.any(String),
      ids: ['card-2', 'card-3'],
    });
    expect(screen.queryByRole('region', { name: 'Selected words' })).toBeNull();
  });

  it('enters empty select mode on x outside cards, respects the 100-word limit on a, and exits on Escape', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });

    await userEvent.keyboard('x');
    expect(screen.getByRole('region', { name: 'Selected words' })).toBeVisible();
    expect(screen.getByText('0 selected')).toBeVisible();

    // Escape closes an open popover first without exiting select mode.
    await userEvent.keyboard('s');
    expect(await screen.findByRole('dialog', { name: 'Sort' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Selected words' })).toBeVisible();

    // `a` respects the 100-word selection limit.
    act(() =>
      useVocabularyStore.setState({
        selecting: true,
        selected: Array.from({ length: 99 }, (_, index) => `other-${index}`),
      }),
    );
    await userEvent.keyboard('a');
    expect(await screen.findByText('Select up to 100 words at a time.')).toBeVisible();
    expect(screen.getByText('99 selected')).toBeVisible();

    // Escape with no overlay exits select mode and returns focus to Select words.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Selected words' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Select words' })).toHaveFocus();
  });

  it('suppresses vocabulary shortcuts when holding modifiers or while popovers or modal dialogs are open', async () => {
    await openScreen(listRoute(() => listAnswer(three)));
    await screen.findByRole('button', { name: 'word01' });

    // Modifier keys do not trigger page shortcuts.
    await userEvent.keyboard('{Control>}2{/Control}');
    await userEvent.keyboard('{Control>}s{/Control}');
    await userEvent.keyboard('{Control>}x{/Control}');
    expect(useVocabularyStore.getState().query.state).toBe('all');
    expect(useVocabularyStore.getState().selecting).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();

    // Open popover blocks page shortcuts.
    await userEvent.keyboard('s');
    expect(await screen.findByRole('dialog', { name: 'Sort' })).toBeVisible();
    await userEvent.keyboard('2');
    await userEvent.keyboard('x');
    await userEvent.keyboard('/');
    expect(useVocabularyStore.getState().query.state).toBe('all');
    expect(useVocabularyStore.getState().selecting).toBe(false);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();

    // Open modal dialog blocks page shortcuts.
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    try {
      dialog.showModal();
      await userEvent.keyboard('2');
      await userEvent.keyboard('x');
      await userEvent.keyboard('s');
      expect(useVocabularyStore.getState().query.state).toBe('all');
      expect(useVocabularyStore.getState().selecting).toBe(false);
      expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();
    } finally {
      dialog.close();
      dialog.remove();
    }
  });
});
