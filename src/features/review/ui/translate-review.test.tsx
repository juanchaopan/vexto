// The Translate review (.docs/design/screens.md, Translate, screens 46–47 and 63) against
// stand-ins for the review endpoints: the lemma, the plain examples and the four options; immediate
// submit on option click, keys 1–4, or focused-option Enter; direct empty submit via Submit or
// Enter; post-judgment timed auto-advance without audio playback; interruption via Next/Enter,
// example switching, lookup, Select words, or open overlays; cleanup on leave, pagehide, and
// sign-out; offline and server-failure recovery; and lookups in the card's example.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  provideLookup,
  type LookupTarget,
  type SelectionToolRequest,
} from '../../../lib/ui/lookup-bridge.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import { setSpeechElementFactory, stopSpeech } from '../../../lib/ui/speech-audio.ts';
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
  cancelReviewAutoAdvance,
  TRANSLATE_AUTO_ADVANCE_CORRECT_MS,
  TRANSLATE_AUTO_ADVANCE_INCORRECT_MS,
} from './review-auto-advance.ts';
import {
  cardWordUrlRoute,
  countRequests,
  deferredResponse,
  FakeSpeech,
  leaveableReviewPage,
  leaveAndSettle,
  MEANING,
  nextRequests,
  nextRoute,
  noQuestionAnswer,
  noResponse,
  playbackRequests,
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
  cleanup();
  cancelReviewAutoAdvance({ stopAudio: true });
  stopSpeech();
  removeBridge();
  act(() => dismissToast());
});

const options = () => within(screen.getByRole('group', { name: 'Options' })).getAllByRole('button');
const option = (meaning: string) =>
  options().find((button) => button.textContent?.startsWith(meaning)) as HTMLElement;
const findLemma = (lemma: string, timeout?: number) =>
  screen.findByText(lemma, { selector: 'p[lang="en"]' }, timeout ? { timeout } : undefined);
const getLemma = (lemma: string) => screen.getByText(lemma, { selector: 'p[lang="en"]' });

const translateDeck = (...cards: Array<[cardId: string, lemma: string]>) =>
  nextRoute(
    ...cards.map(
      ([cardId, lemma]) =>
        () =>
          questionAnswer(translateQuestion({ cardId, lemma })),
    ),
    () => noQuestionAnswer(null),
  );

const waitMs = (ms: number) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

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

  it('submits immediately on option click, locks controls while pending, refreshes counts, and plays no audio', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const pending = deferredResponse();
    const sent = await openTranslate(
      submitRoute(() => pending.promise),
      cardWordUrlRoute(),
    );
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await userEvent.click(option(MEANING));

    await waitFor(() => expect(submits(sent)).toHaveLength(1));
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'true');
    for (const button of options()) {
      expect(button).toBeDisabled();
    }
    const submitButton = screen.getByRole('button', { name: 'Submit' });
    expect(submitButton).toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-busy', 'true');
    expect(submitButton.querySelector('[data-icon="loader-circle"]')).not.toBeNull();

    // Duplicate click or keyboard input while sending is ignored.
    fireEvent.click(option('持久的；持续很久的'));
    fireEvent.keyDown(document, { key: '1', bubbles: true, cancelable: true });
    fireEvent.keyDown(document, { key: 'Enter', bubbles: true, cancelable: true });
    expect(submits(sent)).toHaveLength(1);
    expect(option(MEANING)).toHaveAttribute('aria-pressed', 'true');

    pending.resolve(resultAnswer({ answer: MEANING, round: 1 }));
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)[0].body).toMatchObject({
      cardId: 'card-1',
      mode: 'translate',
      answer: { optionId: 'option-2' },
    });
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
    for (const button of options()) {
      expect(button).toBeDisabled();
    }
    expect(playbackRequests(sent)).toHaveLength(0);
    expect(speech.playCalls).toHaveLength(0);
  });

  it('says Complete without inserting the answer when a Translate answer completes the mode', async () => {
    await openTranslate(submitRoute(() => resultAnswer({ answer: MEANING, round: 7 })));

    await userEvent.click(option(MEANING));

    expect(await screen.findByText('Correct · Complete')).toBeVisible();
  });

  it('marks a wrong choice and names the right meaning', async () => {
    await openTranslate(
      submitRoute(() => resultAnswer({ result: 'incorrect', answer: MEANING, round: 2 })),
    );

    await userEvent.click(option('持久的；持续很久的'));

    expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();
    const wrong = option('持久的；持续很久的');
    expect(wrong.className).toContain('text-danger');
    expect(wrong.querySelector('[data-icon="x"]')).not.toBeNull();
    expect(option(MEANING).querySelector('[data-icon="x"]')).toBeNull();
  });

  it('submits an empty answer directly via Submit click and Enter without marking any option wrong', async () => {
    for (const trigger of ['click', 'enter'] as const) {
      const sent = await openTranslate(
        submitRoute(() => resultAnswer({ result: 'incorrect', answer: MEANING, round: 2 })),
      );
      await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

      if (trigger === 'click') {
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      } else {
        await userEvent.keyboard('{Enter}');
      }

      expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();
      expect(screen.queryByText('Select an option.')).toBeNull();
      expect(submits(sent)).toHaveLength(1);
      expect(submits(sent)[0].body).toMatchObject({
        cardId: 'card-1',
        mode: 'translate',
        answer: { optionId: null },
      });
      await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
      for (const button of options()) {
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute('aria-pressed', 'false');
        expect(button.className).not.toContain('text-danger');
        expect(button.querySelector('[data-icon="x"]')).toBeNull();
      }
      expect(playbackRequests(sent)).toHaveLength(0);

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      act(() => dismissToast());
    }
  });

  it('submits immediately on keys 1-4 (ignoring auto-repeat) and submits once on focused-option Enter', async () => {
    const cases: Array<[key: string, expectedId: string]> = [
      ['1', 'option-1'],
      ['2', 'option-2'],
      ['3', 'option-3'],
      ['4', 'option-4'],
    ];
    for (const [key, expectedId] of cases) {
      const sent = await openTranslate(
        submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
      );

      fireEvent.keyDown(document, { key, repeat: true, bubbles: true, cancelable: true });
      expect(submits(sent)).toHaveLength(0);

      await userEvent.keyboard(key);
      expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
      expect(submits(sent)).toHaveLength(1);
      expect(submits(sent)[0].body).toMatchObject({
        cardId: 'card-1',
        mode: 'translate',
        answer: { optionId: expectedId },
      });

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
    }

    // Focusing an option via keyboard and pressing Enter submits that option once without a
    // duplicate document-level Enter submission.
    const sent = await openTranslate(
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );
    const target = option(MEANING);
    target.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(submits(sent)).toHaveLength(1);
    expect(submits(sent)[0].body).toMatchObject({ answer: { optionId: 'option-2' } });
    cleanup();
    cancelReviewAutoAdvance({ stopAudio: true });

    // Submitting with 1–4 clears focus from any previously focused toolbar button so Enter
    // immediately advances to Next instead of reactivating that button.
    standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );
    renderWithCache(reviewPage('translate'));
    expect(await findLemma('resilient')).toBeVisible();
    const selectWords = screen.getByRole('button', { name: 'Select words for lookup' });
    selectWords.focus();
    await userEvent.keyboard('2');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(selectWords).not.toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(await findLemma('tenacious')).toBeVisible();
    expect(openSelectionTool).not.toHaveBeenCalled();
  });

  it('auto-advances after 800 ms on correct answers (to next card and empty state) with zero audio', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
      cardWordUrlRoute(),
    );
    renderWithCache(reviewPage('translate'));
    await findLemma('resilient');

    await userEvent.click(option(MEANING));
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();

    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS - 300);
    expect(getLemma('resilient')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(1);

    expect(await findLemma('tenacious', 1500)).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    await userEvent.keyboard('2');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    expect(await screen.findByText('No reviews due.', {}, { timeout: 1500 })).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
    expect(playbackRequests(sent)).toHaveLength(0);
    expect(speech.playCalls).toHaveLength(0);
  });

  it('auto-advances after 1500 ms on incorrect option and empty submit with zero audio', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => resultAnswer({ result: 'incorrect', answer: MEANING, round: 1 })),
      cardWordUrlRoute(),
    );
    renderWithCache(reviewPage('translate'));
    await findLemma('resilient');

    // 1. Incorrect option submit does not advance at 800 ms and advances after 1500 ms.
    await userEvent.click(option('持久的；持续很久的'));
    expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();

    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 150);
    expect(getLemma('resilient')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(1);

    expect(await findLemma('tenacious', TRANSLATE_AUTO_ADVANCE_INCORRECT_MS)).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    // 2. Empty submit does not advance at 800 ms and advances after 1500 ms.
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();

    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 150);
    expect(getLemma('tenacious')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    expect(
      await screen.findByText(
        'No reviews due.',
        {},
        { timeout: TRANSLATE_AUTO_ADVANCE_INCORRECT_MS },
      ),
    ).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
    expect(playbackRequests(sent)).toHaveLength(0);
    expect(speech.playCalls).toHaveLength(0);
  });

  it('cancels auto-advance immediately on manual Next click and Enter without double-fetching', async () => {
    const sent = standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
    );
    renderWithCache(reviewPage('translate'));
    await findLemma('resilient');

    await userEvent.click(option(MEANING));
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await findLemma('tenacious')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
    expect(getLemma('tenacious')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);

    await userEvent.keyboard('2');
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);

    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
    expect(nextRequests(sent)).toHaveLength(3);
  });

  it('cancels auto-advance on example switching (arrows, button, swipe), word lookup, and Select words (button and w)', async () => {
    const verifyInterruption = async (
      action:
        | 'arrow-right'
        | 'arrow-left'
        | 'next-button'
        | 'swipe'
        | 'lookup'
        | 'select-words-button'
        | 'select-words-key',
    ) => {
      const sent = standIn(
        fetchMock,
        translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
        submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
      );
      renderWithCache(reviewPage('translate'));
      await findLemma('resilient');

      if (action === 'arrow-left') {
        await userEvent.keyboard('{ArrowRight}');
        expect(screen.getByText('2 / 2')).toBeVisible();
      }

      await userEvent.click(option(MEANING));
      expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();

      if (action === 'arrow-right') {
        await userEvent.keyboard('{ArrowRight}');
        expect(screen.getByText('2 / 2')).toBeVisible();
      } else if (action === 'arrow-left') {
        await userEvent.keyboard('{ArrowLeft}');
        expect(screen.getByText('1 / 2')).toBeVisible();
      } else if (action === 'next-button') {
        await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
        expect(screen.getByText('2 / 2')).toBeVisible();
      } else if (action === 'swipe') {
        const carousel = screen.getByRole('group', { name: 'Examples' });
        fireEvent.pointerDown(carousel, { clientX: 200, clientY: 20 });
        fireEvent.pointerUp(carousel, { clientX: 120, clientY: 22 });
        expect(screen.getByText('2 / 2')).toBeVisible();
      } else if (action === 'lookup') {
        await userEvent.click(
          within(screen.getByRole('group', { name: 'Examples' })).getByText('adapt'),
        );
        expect(lookUp).toHaveBeenCalledOnce();
      } else if (action === 'select-words-button') {
        await userEvent.click(screen.getByRole('button', { name: 'Select words for lookup' }));
        expect(openSelectionTool).toHaveBeenCalledOnce();
      } else {
        await userEvent.keyboard('w');
        expect(openSelectionTool).toHaveBeenCalledOnce();
      }

      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 250);
      expect(getLemma('resilient')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);

      // Manual Next still advances after interruption.
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      expect(await findLemma('tenacious')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      lookUp.mockReset();
      openSelectionTool.mockReset();
      act(() => dismissToast());
    };

    for (const action of [
      'arrow-right',
      'arrow-left',
      'next-button',
      'swipe',
      'lookup',
      'select-words-button',
      'select-words-key',
    ] as const) {
      await verifyInterruption(action);
    }
  });

  it('suppresses auto-advance when an overlay is open or opens before the timer fires, or when interacted while in flight', async () => {
    const pending = deferredResponse();
    let attempt = 0;
    const sent = standIn(
      fetchMock,
      translateDeck(['card-1', 'first'], ['card-2', 'second'], ['card-3', 'third']),
      submitRoute(() => {
        attempt += 1;
        return attempt === 3 ? pending.promise : resultAnswer({ answer: MEANING, round: 1 });
      }),
    );
    renderWithCache(reviewPage('translate'));
    await screen.findByText('first');

    // 1. Overlay already open when response arrives suppresses auto-advance.
    const lookupLayer = document.createElement('div');
    lookupLayer.setAttribute('data-lookup-layer', '');
    document.body.append(lookupLayer);
    try {
      await userEvent.click(option(MEANING));
      expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
      expect(screen.getByText('first')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);
    } finally {
      lookupLayer.remove();
    }

    // 2. Dialog opening while waiting prevents auto-advance underneath the overlay.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('second');
    await userEvent.click(option(MEANING));
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();

    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    try {
      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
      expect(screen.getByText('second')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);
    } finally {
      dialog.remove();
    }

    // 3. Switching example while submit is in flight suppresses auto-advance when it resolves.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('third');
    await userEvent.click(option(MEANING));
    await waitFor(() => expect(submits(sent)).toHaveLength(3));
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(screen.getByText('2 / 2')).toBeVisible();

    pending.resolve(resultAnswer({ answer: MEANING, round: 1 }));
    expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
    expect(screen.getByText('third')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(3);
  });

  it('cancels auto-advance on Close, Shift+Escape, unmount, pagehide, and sign-out without stale fetches', async () => {
    for (const trigger of ['close', 'shift-escape', 'unmount', 'pagehide', 'signout'] as const) {
      const sent = standIn(
        fetchMock,
        translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
        submitRoute(() => resultAnswer({ answer: MEANING, round: 1 })),
      );
      renderWithCache(leaveableReviewPage('translate'));
      await findLemma('resilient');

      await userEvent.click(option(MEANING));
      expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();

      if (trigger === 'close') {
        await userEvent.click(
          screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
        );
      } else if (trigger === 'shift-escape') {
        await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
      } else if (trigger === 'unmount') {
        fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
        await screen.findByText('Other page');
      } else if (trigger === 'pagehide') {
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
        });
      } else {
        act(() => {
          runSignOutCleanups();
        });
      }

      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
      expect(nextRequests(sent)).toHaveLength(1);

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      act(() => dismissToast());
    }
  });

  it('handles offline (NO_RESPONSE) for option and empty submits, retrying the same operationId without auto-advance', async () => {
    for (const kind of ['option', 'empty'] as const) {
      let offline = true;
      const sent = standIn(
        fetchMock,
        translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
        submitRoute(() => {
          if (offline) {
            offline = false;
            return noResponse();
          }
          return resultAnswer({
            result: kind === 'option' ? 'correct' : 'incorrect',
            answer: MEANING,
            round: 1,
          });
        }),
      );
      renderWithCache(reviewPage('translate'));
      await findLemma('resilient');

      if (kind === 'option') {
        await userEvent.keyboard('2');
      } else {
        await userEvent.keyboard('{Enter}');
      }

      expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
      for (const button of options()) {
        expect(button).toBeDisabled();
      }
      expect(option(MEANING)).toHaveAttribute('aria-pressed', kind === 'option' ? 'true' : 'false');

      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
      expect(getLemma('resilient')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);

      if (kind === 'option') {
        await userEvent.keyboard('{Enter}');
        expect(await screen.findByText('Correct · Next review in 1 day')).toBeVisible();
      } else {
        await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText(`${MEANING} · Try again in 10 mins`)).toBeVisible();
      }

      const [first, second] = submits(sent);
      expect(second.body).toEqual(first.body);
      expect(first.body).toMatchObject({
        answer: { optionId: kind === 'option' ? 'option-2' : null },
      });

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      act(() => dismissToast());
    }
  });

  it('unlocks options after 500/503 preserving state, resends same operationId on toast Retry, and uses a new operationId on new submits', async () => {
    const newOpScenarios = [
      { initial: 'option' as const, action: 'same-option' as const, expectedOption: 'option-2' },
      { initial: 'option' as const, action: 'other-option' as const, expectedOption: 'option-3' },
      { initial: 'option' as const, action: 'digit-key' as const, expectedOption: 'option-4' },
      { initial: 'option' as const, action: 'submit-button' as const, expectedOption: 'option-2' },
      { initial: 'option' as const, action: 'enter-key' as const, expectedOption: 'option-2' },
      { initial: 'empty' as const, action: 'submit-button' as const, expectedOption: null },
      { initial: 'empty' as const, action: 'enter-key' as const, expectedOption: null },
    ];

    // 1. Toast Retry resends the exact same operationId (both option submit and empty submit).
    for (const initial of ['option', 'empty'] as const) {
      let fail = true;
      const sent = standIn(
        fetchMock,
        translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
        submitRoute(() => {
          if (fail) {
            fail = false;
            return json(503, errorBody('UNAVAILABLE', true));
          }
          return resultAnswer({
            result: initial === 'option' ? 'correct' : 'incorrect',
            answer: MEANING,
            round: 1,
          });
        }),
      );
      renderWithCache(reviewPage('translate'));
      await findLemma('resilient');

      if (initial === 'option') {
        await userEvent.click(option(MEANING));
      } else {
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      }

      expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
      for (const button of options()) {
        expect(button).toBeEnabled();
      }
      expect(option(MEANING)).toHaveAttribute(
        'aria-pressed',
        initial === 'option' ? 'true' : 'false',
      );

      await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
      expect(getLemma('resilient')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);

      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(submits(sent)).toHaveLength(2));
      const [first, second] = submits(sent);
      expect(second.body).toEqual(first.body);

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      act(() => dismissToast());
    }

    // 2. Every interactive submit path after 500/503 sends a NEW operationId.
    for (const scenario of newOpScenarios) {
      let fail = true;
      const sent = await openTranslate(
        submitRoute(() => {
          if (fail) {
            fail = false;
            return json(500, errorBody('INTERNAL', true));
          }
          return resultAnswer({
            result: scenario.expectedOption === 'option-2' ? 'correct' : 'incorrect',
            answer: MEANING,
            round: 1,
          });
        }),
      );

      if (scenario.initial === 'option') {
        await userEvent.click(option(MEANING));
      } else {
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      }

      expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
      for (const button of options()) {
        expect(button).toBeEnabled();
      }
      expect(option(MEANING)).toHaveAttribute(
        'aria-pressed',
        scenario.initial === 'option' ? 'true' : 'false',
      );

      if (scenario.action === 'same-option') {
        await userEvent.click(option(MEANING));
      } else if (scenario.action === 'other-option') {
        await userEvent.click(option('准确的；精确的'));
      } else if (scenario.action === 'digit-key') {
        await userEvent.keyboard('4');
      } else if (scenario.action === 'submit-button') {
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      } else {
        await userEvent.keyboard('{Enter}');
      }

      await waitFor(() => expect(submits(sent)).toHaveLength(2));
      const firstBody = submits(sent)[0].body as {
        operationId: string;
        answer: { optionId: string | null };
      };
      const secondBody = submits(sent)[1].body as {
        operationId: string;
        answer: { optionId: string | null };
      };
      expect(secondBody.operationId).not.toBe(firstBody.operationId);
      expect(secondBody.answer).toEqual({ optionId: scenario.expectedOption });

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      act(() => dismissToast());
    }
  });

  it('does not auto-advance on 409 CONFLICT or 404 NOT_FOUND', async () => {
    // 409 CONFLICT
    const sentConflict = standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => json(409, errorBody('CONFLICT'))),
    );
    renderWithCache(reviewPage('translate'));
    await findLemma('resilient');

    await userEvent.click(option(MEANING));
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
    expect(getLemma('resilient')).toBeVisible();
    expect(nextRequests(sentConflict)).toHaveLength(1);
    cleanup();
    cancelReviewAutoAdvance({ stopAudio: true });

    // 404 NOT_FOUND advances immediately to the next question once without scheduling auto-advance.
    const sentDeleted = standIn(
      fetchMock,
      translateDeck(['card-1', 'resilient'], ['card-2', 'tenacious']),
      submitRoute(() => json(404, errorBody('NOT_FOUND'))),
    );
    renderWithCache(reviewPage('translate'));
    await findLemma('resilient');

    await userEvent.click(option(MEANING));
    expect(await screen.findByText('This word was deleted.')).toBeVisible();
    expect(await findLemma('tenacious')).toBeVisible();
    expect(nextRequests(sentDeleted)).toHaveLength(2);
    await waitMs(TRANSLATE_AUTO_ADVANCE_CORRECT_MS + 200);
    expect(getLemma('tenacious')).toBeVisible();
    expect(nextRequests(sentDeleted)).toHaveLength(2);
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
      await waitFor(() => expect(submits(sent)).toHaveLength(1));

      await leaveAndSettle(pending.resolve, makeResponse());

      expect(screen.queryByText(toastText)).toBeNull();
    },
  );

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

    const nextExample = screen.getByRole('button', { name: 'Next example' });
    nextExample.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(submits(sent)).toHaveLength(0);

    const selectWords = screen.getByRole('button', { name: 'Select words for lookup' });
    selectWords.focus();
    await userEvent.keyboard('{Enter}');
    expect(openSelectionTool).toHaveBeenCalledOnce();
    expect(submits(sent)).toHaveLength(0);
  });

  it('does not let a synchronous digit key overwrite the option after an immediate submit starts', async () => {
    const pending = deferredResponse();
    const sent = await openTranslate(submitRoute(() => pending.promise));

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }),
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
