// The Translate review (.docs/design/screens.md, Translate, screens 46–47 and 63) against
// stand-ins for the review endpoints: the lemma, the plain examples and the four options; no
// option chosen; a chosen option pressed; a right and a wrong answer with the options locked and
// the wrong choice marked; and lookups in the card's example.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  provideLookup,
  type LookupTarget,
  type SelectionToolRequest,
} from '../../../lib/ui/lookup-bridge.ts';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import { clearVocabularyReturn, peekVocabularyReturn } from '../../../lib/ui/vocabulary-return.ts';
import {
  errorBody,
  json,
  renderWithCache,
  standIn,
  type Route,
} from '../../vocabulary/ui/testing.tsx';
import {
  deferredResponse,
  leaveableReviewPage,
  leaveAndSettle,
  MEANING,
  nextRequests,
  nextRoute,
  noQuestionAnswer,
  noResponse,
  questionAnswer,
  resultAnswer,
  reviewPage,
  submitRoute,
  submits,
  translateQuestion,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/translate',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');
const lookUp = vi.fn<(target: LookupTarget) => void>();
const openSelectionTool = vi.fn<(request: SelectionToolRequest) => void>();
let removeBridge: () => void = () => undefined;

beforeEach(() => {
  fetchMock.mockReset();
  router.replace.mockReset();
  router.back.mockReset();
  lookUp.mockReset();
  openSelectionTool.mockReset();
  clearVocabularyReturn();
  removeBridge = provideLookup({ lookUp, openSelectionTool });
});

afterEach(() => {
  removeBridge();
  act(() => dismissToast());
  cleanup();
});

const options = () => within(screen.getByRole('group', { name: 'Options' })).getAllByRole('button');
const option = (meaning: string) =>
  options().find((button) => button.textContent?.startsWith(meaning)) as HTMLElement;

async function openTranslate(...routes: Route[]) {
  const sent = standIn(
    fetchMock,
    nextRoute(() => questionAnswer(translateQuestion())),
    ...routes,
  );
  renderWithCache(reviewPage('translate'));
  await waitFor(() => expect(nextRequests(sent).length).toBeGreaterThan(0));
  await screen.findByRole('group', { name: 'Options' });
  return sent;
}

describe('the Translate review', () => {
  it('shows the lemma, the example as it is and the four options in order', async () => {
    await openTranslate();

    expect(screen.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
    const example = screen
      .getByRole('group', { name: 'Examples' })
      .querySelector('[data-lookup-text]');
    expect(example?.textContent).toBe('A resilient city can adapt to unexpected challenges.');
    expect(example?.querySelector('mark')).toBeNull();
    expect(options().map((one) => one.textContent)).toEqual([
      '持久的；持续很久的adjective',
      `${MEANING}adjective`,
      '准确的；精确的adjective',
      '脆弱的；易受损的adjective',
    ]);
    expect(screen.getByText('Round 3')).toBeVisible();
  });

  it('asks for an option before sending anything', async () => {
    const sent = await openTranslate();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Select an option.')).toBeVisible();
    expect(submits(sent)).toHaveLength(0);
  });

  it('sends the chosen option and locks the options after a right answer', async () => {
    const sent = await openTranslate(
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );

    await userEvent.click(option(MEANING));
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)[0].body).toMatchObject({
      cardId: 'card-1',
      mode: 'translate',
      answer: { optionId: 'option-2' },
    });
    for (const button of options()) {
      expect(button).toBeDisabled();
    }
  });

  it('says Complete without inserting the answer when a Translate answer completes the mode', async () => {
    await openTranslate(submitRoute(() => resultAnswer({ answer: MEANING, round: 7 })));

    await userEvent.click(option(MEANING));
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Correct · Complete')).toBeVisible();
  });

  it('marks a wrong choice and names the right meaning', async () => {
    await openTranslate(
      submitRoute(() => resultAnswer({ result: 'incorrect', answer: MEANING, round: 2 })),
    );

    await userEvent.click(option('持久的；持续很久的'));
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();
    const wrong = option('持久的；持续很久的');
    expect(wrong.className).toContain('text-danger');
    expect(wrong.querySelector('[data-icon="x"]')).not.toBeNull();
    expect(option(MEANING).querySelector('[data-icon="x"]')).toBeNull();
  });

  it('looks up a word of the example in the card’s example', async () => {
    await openTranslate();

    await userEvent.click(
      within(screen.getByRole('group', { name: 'Examples' })).getByText('adapt'),
    );

    expect(lookUp).toHaveBeenCalledWith({
      context: { kind: 'vocabulary-example', cardId: 'card-1', exampleId: 'example-1' },
      contextText: 'A resilient city can adapt to unexpected challenges.',
      selection: { start: 21, end: 26 },
    });
  });

  it.each([
    [
      '503 UNAVAILABLE',
      () => json(503, errorBody('UNAVAILABLE', true)),
      "Couldn't save your answer.",
    ],
    ['404 NOT_FOUND', () => json(404, errorBody('NOT_FOUND')), 'This word was deleted.'],
  ])(
    'suppresses the error toast when a %s submit finishes after leaving',
    async (_, makeResponse, toastText) => {
      const pending = deferredResponse();
      const sent = standIn(
        fetchMock,
        nextRoute(() => questionAnswer(translateQuestion())),
        submitRoute(() => pending.promise),
      );
      renderWithCache(leaveableReviewPage('translate'));
      await screen.findByRole('group', { name: 'Options' });

      await userEvent.click(option(MEANING));
      await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() => expect(submits(sent)).toHaveLength(1));

      await leaveAndSettle(pending.resolve, makeResponse());

      expect(screen.queryByText(toastText)).toBeNull();
    },
  );

  it('selects options with keys 1-4, submits with Enter and advances Next with Enter', async () => {
    const sent = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(translateQuestion()),
        () => noQuestionAnswer(null),
      ),
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );
    renderWithCache(reviewPage('translate'));
    await screen.findByRole('group', { name: 'Options' });

    await userEvent.keyboard('2');
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'true');
    await userEvent.keyboard('4');
    expect(option('脆弱的；易受损的')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.keyboard('2');
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'true');

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)).toHaveLength(1);
    expect(submits(sent)[0].body).toMatchObject({ answer: { optionId: 'option-2' } });

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('blurs an option on pointer click so Enter submits immediately, and lets keyboard Enter select then submit', async () => {
    const sent = await openTranslate(
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );

    const target = option(MEANING);
    await userEvent.click(target);
    expect(target).not.toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)).toHaveLength(1);
  });

  it('lets Enter select a focused unselected option first and submit on the second Enter', async () => {
    const sent = await openTranslate(
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );

    const target = option(MEANING);
    target.focus();
    await userEvent.keyboard('{Enter}');
    expect(target).toHaveAttribute('aria-pressed', 'true');
    expect(target).toHaveFocus();
    expect(submits(sent)).toHaveLength(0);

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)).toHaveLength(1);
  });

  it('triggers Retry with Enter when offline and keeps Escape from closing review', async () => {
    let offline = true;
    const sent = await openTranslate(
      submitRoute(() => {
        if (offline) {
          offline = false;
          return noResponse();
        }
        return resultAnswer({ answer: MEANING, round: 1 });
      }),
    );

    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    await userEvent.keyboard('2');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    const [first, second] = submits(sent);
    expect(second.body).toEqual(first.body);
  });

  it('suppresses 1-4 and Enter while a lookup layer or popover is open and leaves independent buttons native', async () => {
    const sent = await openTranslate(
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );

    const lookupLayer = document.createElement('div');
    lookupLayer.setAttribute('data-lookup-layer', '');
    document.body.append(lookupLayer);
    try {
      await userEvent.keyboard('2');
      expect(option(MEANING)).toHaveAttribute('aria-pressed', 'false');
      await userEvent.keyboard('{Enter}');
      expect(submits(sent)).toHaveLength(0);
    } finally {
      lookupLayer.remove();
    }

    const popover = document.createElement('div');
    popover.setAttribute('role', 'dialog');
    document.body.append(popover);
    try {
      await userEvent.keyboard('2');
      expect(option(MEANING)).toHaveAttribute('aria-pressed', 'false');
      await userEvent.keyboard('{Enter}');
      expect(submits(sent)).toHaveLength(0);
    } finally {
      popover.remove();
    }

    await userEvent.keyboard('2');
    const nextExample = screen.getByRole('button', { name: 'Next example' });
    nextExample.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(submits(sent)).toHaveLength(0);

    // Selecting an option via 1–4 moves focus to that option so Enter submits even when focus was
    // previously sitting on an independent button such as Select words.
    const selectWords = screen.getByRole('button', { name: 'Select words for lookup' });
    selectWords.focus();
    await userEvent.keyboard('2');
    expect(option(MEANING)).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)).toHaveLength(1);
    expect(openSelectionTool).not.toHaveBeenCalled();
  });

  it('does not let a synchronous digit key overwrite the option after Enter starts submitting', async () => {
    const pending = deferredResponse();
    const sent = await openTranslate(submitRoute(() => pending.promise));

    await userEvent.keyboard('1');
    expect(option('持久的；持续很久的')).toHaveAttribute('aria-pressed', 'true');

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }),
      );
    });

    await waitFor(() => expect(submits(sent)).toHaveLength(1));
    expect(submits(sent)[0].body).toMatchObject({ answer: { optionId: 'option-1' } });
    expect(option('持久的；持续很久的')).toHaveAttribute('aria-pressed', 'true');
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'false');

    pending.resolve(resultAnswer({ result: 'incorrect', answer: MEANING, round: 2 }));
    expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();
  });

  it('switches examples with ArrowLeft/ArrowRight, opens Select words with w, and exits only on Shift+Escape', async () => {
    await openTranslate();

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(await screen.findByText('Example 2 of 2')).toBeVisible();

    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(await screen.findByText('Example 1 of 2')).toBeVisible();

    await userEvent.keyboard('w');
    expect(openSelectionTool).toHaveBeenCalledOnce();
    expect(openSelectionTool).toHaveBeenCalledWith({
      anchor: screen.getByRole('button', { name: 'Select words for lookup' }),
      context: {
        kind: 'example',
        lookup: { kind: 'vocabulary-example', cardId: 'card-1', exampleId: 'example-1' },
        text: 'A resilient city can adapt to unexpected challenges.',
      },
    });

    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
    expect(peekVocabularyReturn()).toEqual({ focus: '[data-review-mode="translate"]' });
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');
  });

  it('pauses Translate example navigation, w, and Shift+Escape during overlays or modifier keys', async () => {
    await openTranslate();

    const overlays = [
      () => {
        const el = document.createElement('div');
        el.setAttribute('data-lookup-layer', '');
        return el;
      },
      () => {
        const el = document.createElement('div');
        el.setAttribute('role', 'dialog');
        return el;
      },
      () => {
        const el = document.createElement('dialog');
        el.setAttribute('open', '');
        return el;
      },
    ];
    for (const makeOverlay of overlays) {
      const overlay = makeOverlay();
      document.body.append(overlay);
      try {
        await userEvent.keyboard('{ArrowRight}');
        await userEvent.keyboard('w');
        await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
        expect(screen.getByText('1 / 2')).toBeVisible();
        expect(openSelectionTool).not.toHaveBeenCalled();
        expect(router.replace).not.toHaveBeenCalled();
      } finally {
        overlay.remove();
      }
    }

    fireEvent.keyDown(document.body, { key: 'ArrowRight', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'w', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape', shiftKey: true, altKey: true });
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(openSelectionTool).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});
