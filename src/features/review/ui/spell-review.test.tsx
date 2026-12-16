// The Spell review (.docs/design/screens.md, 复习 and Spell, screens 43–45, 48–50, 71–72)
// against stand-ins for the review endpoints: the question with its hidden word, direct empty and
// whitespace submissions, right and wrong answers, post-judgment sequential word -> example
// auto-play and auto-advance with silent degradation, manual interruption, and leave/pagehide/
// sign-out cleanup, the next question and the empty state, an answer sent without a response,
// changed on another device, a deleted card, a failed submit with Retry, a failed load, lookups
// beside the blank, the example audio and closing back to Vocabulary.
import { useQuery } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { takeAudioFocus } from '../../../lib/ui/audio-focus.ts';
import {
  provideLookup,
  type LookupTarget,
  type SelectionToolRequest,
} from '../../../lib/ui/lookup-bridge.ts';
import { runSignOutCleanups } from '../../../lib/ui/sign-out-cleanup.ts';
import {
  setSpeechElementFactory,
  speechQueryKey,
  stopSpeech,
} from '../../../lib/ui/speech-audio.ts';
import { installFakeAudioSession } from '../../../lib/ui/testing.ts';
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
  REVIEW_AUTO_FALLBACK_DELAY_MS,
  REVIEW_AUTO_STEP_DELAY_MS,
} from './review-auto-advance.ts';
import {
  cardWordUrlRoute,
  countRequests,
  deferredResponse,
  FakeSpeech,
  futureExpiry,
  installDualSpeechSlots,
  lastPlaybackSignal as lastPlaybackSignalFrom,
  leaveableReviewPage,
  leaveAndSettle,
  MEANING,
  nextRequests,
  nextRoute,
  noQuestionAnswer,
  noResponse,
  playbackRequests,
  questionAnswer,
  readyCardAudio,
  resultAnswer,
  reviewPage,
  spellQuestion,
  submitRoute,
  submits,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/spell',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');
const lastPlaybackSignal = () => lastPlaybackSignalFrom(fetchMock);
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

const field = () => screen.getByRole('textbox', { name: 'Your answer' });
const exampleText = () =>
  screen.getByRole('group', { name: 'Examples' }).querySelector('[data-lookup-text]');

const failingOnce = (failure: () => Response, then: () => Response) => {
  let attempts = 0;
  return () => {
    attempts += 1;
    return attempts === 1 ? failure() : then();
  };
};

async function openSpell(...routes: Route[]) {
  const sent = standIn(fetchMock, ...routes);
  renderWithCache(reviewPage('spell'));
  await waitFor(() => expect(nextRequests(sent).length).toBeGreaterThan(0));
  return sent;
}

async function openQuestion(...routes: Route[]) {
  const sent = await openSpell(
    nextRoute(() => questionAnswer(spellQuestion())),
    ...routes,
  );
  await screen.findByText(MEANING);
  return sent;
}

async function answer(text: string) {
  await userEvent.fill(field(), text);
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
}

const spellDeck = (...cards: Array<[cardId: string, meaningZh: string]>) =>
  nextRoute(
    ...cards.map(
      ([cardId, meaningZh]) =>
        () =>
          questionAnswer(spellQuestion({ cardId, meaningZh })),
    ),
    () => noQuestionAnswer(null),
  );

function ActiveVocabularyView({ load }: { load: () => Promise<string> }) {
  const { data } = useQuery({
    queryKey: ['vocabulary', 'list'],
    queryFn: load,
    staleTime: Infinity,
  });
  return <div>{data ?? 'Loading vocabulary'}</div>;
}

describe('the Spell review', () => {
  it('shows the meaning, the example with a blank and the round, and pauses what plays', async () => {
    const holder = { pause: vi.fn() };
    takeAudioFocus(holder);

    await openQuestion();

    expect(screen.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
    expect(screen.getByText('adjective')).toBeVisible();
    expect(screen.getByRole('img', { name: 'Hidden word' })).toBeInTheDocument();
    expect(exampleText()?.textContent).toBe('A  city can adapt to unexpected challenges.');
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(screen.getByText('Round 3')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play the full example' })).toBeVisible();
    expect(field()).toHaveAttribute('autocapitalize', 'off');
    expect(field()).toHaveAttribute('spellcheck', 'false');
    expect(field()).toHaveAttribute('maxlength', '80');
    expect(holder.pause).toHaveBeenCalledOnce();
  });

  it('keeps the answer while the arrows change the example', async () => {
    await openQuestion();
    await userEvent.fill(field(), 'resil');

    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));

    expect(exampleText()?.textContent).toBe('She remained  during a difficult first year abroad.');
    expect(field()).toHaveValue('resil');
  });

  it('submits empty and whitespace-only answers directly via Submit and Enter without blocking', async () => {
    const scenarios = [
      { value: '', trigger: 'click' as const },
      { value: '', trigger: 'enter-input' as const },
      { value: '   ', trigger: 'click' as const },
      { value: '   ', trigger: 'enter-input' as const },
      { value: '   ', trigger: 'enter-body' as const },
    ];

    for (const scenario of scenarios) {
      const sent = await openQuestion(
        submitRoute(() => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 })),
      );
      await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

      if (scenario.value !== '') {
        await userEvent.fill(field(), scenario.value);
      }
      if (scenario.trigger === 'click') {
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
      } else if (scenario.trigger === 'enter-input') {
        field().focus();
        await userEvent.keyboard('{Enter}');
      } else {
        field().blur();
        await userEvent.keyboard('{Enter}');
      }

      expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
      expect(screen.queryByText('Enter your answer.')).toBeNull();
      expect(field()).toHaveAttribute('readonly');
      expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
      expect(submits(sent)).toHaveLength(1);
      expect(submits(sent)[0].body).toEqual({
        operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        cardId: 'card-1',
        mode: 'spell',
        answer: { text: scenario.value },
      });
      await waitFor(() => expect(countRequests(sent)).toHaveLength(2));

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      stopSpeech();
    }
  });

  it('shows a right answer with its wait, locks the field and asks for the counts again', async () => {
    const sent = await openQuestion(submitRoute(() => resultAnswer({ round: 3 })));
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await answer('resilient');

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(field()).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
    expect(submits(sent)[0].body).toEqual({
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      cardId: 'card-1',
      mode: 'spell',
      answer: { text: 'resilient' },
    });
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('shows a wrong answer with the lemma', async () => {
    await openQuestion(submitRoute(() => resultAnswer({ result: 'incorrect', round: 1 })));

    await answer('resiliant');

    expect(await screen.findByText('resilient · Try again in 10 mins')).toBeVisible();
  });

  it('says Complete when the answer completes the mode', async () => {
    await openQuestion(submitRoute(() => resultAnswer({ round: 7 })));

    await answer('resilient');

    expect(await screen.findByText('Correct · Complete')).toBeVisible();
  });

  it('asks the next question with Next and shows when the next review falls due', async () => {
    const inFourHours = new Date(Date.now() + 4 * 3_600_000 - 60_000).toISOString();
    const sent = await openSpell(
      nextRoute(
        () => questionAnswer(spellQuestion()),
        () => noQuestionAnswer(inFourHours),
      ),
      submitRoute(() => resultAnswer()),
    );
    await screen.findByText(MEANING);
    await answer('resilient');

    await userEvent.click(await screen.findByRole('button', { name: 'Next' }));

    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(screen.getByText('Next review in 4 hours.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('shows no next time when nothing will fall due', async () => {
    await openSpell(nextRoute(() => noQuestionAnswer(null)));

    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(screen.queryByText(/Next review in/)).toBeNull();
  });

  it('keeps an answer sent without a response and sends the same operation with Retry', async () => {
    const sent = await openQuestion(submitRoute(failingOnce(noResponse, () => resultAnswer())));
    await answer('resilient');

    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(field()).toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = submits(sent);
    expect(second.body).toEqual(first.body);
  });

  it('says the word changed on another device and offers Next', async () => {
    await openQuestion(submitRoute(() => json(409, errorBody('CONFLICT'))));

    await answer('resilient');

    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next' })).toBeVisible();
  });

  it('says a deleted word was deleted and asks the next question', async () => {
    const sent = await openSpell(
      nextRoute(
        () => questionAnswer(spellQuestion()),
        () => noQuestionAnswer(null),
      ),
      submitRoute(() => json(404, errorBody('NOT_FOUND'))),
    );
    await screen.findByText(MEANING);

    await answer('resilient');

    expect(await screen.findByText('This word was deleted.')).toBeVisible();
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('keeps the answer open after a failed submit, and Retry sends the same answer again', async () => {
    const unavailable = () => json(503, errorBody('UNAVAILABLE', true));
    const sent = await openQuestion(submitRoute(failingOnce(unavailable, () => resultAnswer())));
    await answer('resilient');

    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    expect(field()).not.toHaveAttribute('readonly');
    await userEvent.fill(field(), 'resilience');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(field()).toHaveValue('resilient');
    const [first, second] = submits(sent);
    expect(second.body).toEqual(first.body);
  });

  it('shows a failed load with Retry and asks again', async () => {
    const internal = () => json(500, errorBody('INTERNAL', true));
    await openSpell(nextRoute(failingOnce(internal, () => questionAnswer(spellQuestion()))));

    expect(await screen.findByText("Couldn't load the next review.")).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText(MEANING)).toBeVisible();
  });

  it('looks up a word beside the blank in the whole example', async () => {
    await openQuestion();
    const group = screen.getByRole('group', { name: 'Examples' });

    await userEvent.click(within(group).getByText('city'));

    expect(lookUp).toHaveBeenCalledWith({
      context: { kind: 'spell-example', cardId: 'card-1', exampleId: 'example-1' },
      contextText: `A ${' '.repeat(9)} city can adapt to unexpected challenges.`,
      selection: { start: 12, end: 16 },
    });
  });

  it('refuses a selection across the blank', async () => {
    await openQuestion();
    const group = screen.getByRole('group', { name: 'Examples' });
    const before = within(group).getByText('A').firstChild as Node;
    const after = within(group).getByText('city').firstChild as Node;

    // Blurring mimics the pointerdown on the example text that leaves the auto-focused input in
    // WebKit before the browser creates a document selection.
    field().blur();
    window.getSelection()?.setBaseAndExtent(before, 0, after, 4);
    document.dispatchEvent(new PointerEvent('pointerup'));

    expect(await screen.findByText('Select words on one side of the blank.')).toBeVisible();
    expect(lookUp).not.toHaveBeenCalled();
    window.getSelection()?.removeAllRanges();
  });

  it('plays the whole example by its card and example IDs', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion((request) =>
      request.path === '/api/media/playback'
        ? json(200, { data: { url: 'https://audio.test/a.mp3', expiresAt: '', durationMs: 1 } })
        : undefined,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));

    await waitFor(() => expect(speech.src).toBe('https://audio.test/a.mp3'));
    expect(sent.find((request) => request.path === '/api/media/playback')?.body).toEqual({
      kind: 'card-example',
      cardId: 'card-1',
      exampleId: 'example-1',
    });
  });

  it('closes back to Vocabulary with the focus on the Spell button', async () => {
    await openQuestion();

    await userEvent.click(
      screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
    );

    expect(peekVocabularyReturn()).toEqual({ focus: '[data-review-mode="spell"]' });
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');
  });

  it('suppresses the failure toast when a 503 submit finishes after leaving', async () => {
    const pending = deferredResponse();
    const sent = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(spellQuestion())),
      submitRoute(() => pending.promise),
    );
    renderWithCache(leaveableReviewPage('spell'));
    await screen.findByText(MEANING);

    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));

    await leaveAndSettle(pending.resolve, json(503, errorBody('UNAVAILABLE', true)));

    expect(screen.queryByText("Couldn't save your answer.")).toBeNull();
  });

  it('suppresses the deleted toast and next request on 404 after leaving, while refreshing counts', async () => {
    const pending = deferredResponse();
    const sent = standIn(
      fetchMock,
      nextRoute(
        () => questionAnswer(spellQuestion()),
        () => noQuestionAnswer(null),
      ),
      submitRoute(() => pending.promise),
    );
    renderWithCache(leaveableReviewPage('spell'));
    await screen.findByText(MEANING);
    await waitFor(() => expect(countRequests(sent)).toHaveLength(1));

    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));

    await leaveAndSettle(pending.resolve, json(404, errorBody('NOT_FOUND')));

    expect(screen.queryByText('This word was deleted.')).toBeNull();
    expect(nextRequests(sent)).toHaveLength(1);
    await waitFor(() => expect(countRequests(sent)).toHaveLength(2));
  });

  it('refetches an active vocabulary query on 404 after leaving instead of removing it', async () => {
    const pendingSubmit = deferredResponse();
    const loadVocabulary = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('Stale vocabulary')
      .mockResolvedValueOnce('Fresh vocabulary');
    const sent = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(spellQuestion())),
      submitRoute(() => pendingSubmit.promise),
    );
    renderWithCache(leaveableReviewPage('spell', <ActiveVocabularyView load={loadVocabulary} />));
    await screen.findByText(MEANING);

    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));

    await userEvent.click(screen.getByRole('button', { name: 'Leave review' }));
    expect(await screen.findByText('Stale vocabulary')).toBeVisible();
    expect(loadVocabulary).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingSubmit.resolve(json(404, errorBody('NOT_FOUND')));
      await new Promise((done) => setTimeout(done, 20));
    });

    expect(await screen.findByText('Fresh vocabulary')).toBeVisible();
    expect(loadVocabulary).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('This word was deleted.')).toBeNull();
  });

  it('auto-focuses Your answer on fine-pointer devices and skips auto-focus on coarse pointers', async () => {
    const fineSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(pointer: fine)',
          media: query,
        }) as MediaQueryList,
    );
    try {
      await openQuestion();
      expect(field()).toHaveFocus();
    } finally {
      fineSpy.mockRestore();
      cleanup();
    }

    const coarseSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
        }) as MediaQueryList,
    );
    try {
      await openQuestion();
      expect(field()).not.toHaveFocus();
    } finally {
      coarseSpy.mockRestore();
    }
  });

  it('submits and advances Next with Enter even while focus stays on the read-only input, and ignores Escape', async () => {
    const sent = await openSpell(
      nextRoute(
        () => questionAnswer(spellQuestion()),
        () => noQuestionAnswer(null),
      ),
      submitRoute(() => resultAnswer({ round: 3 })),
    );
    await screen.findByText(MEANING);

    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(field()).toHaveAttribute('readonly');
    expect(field()).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('triggers Retry with Enter when offline from the read-only input and suppresses Enter while a lookup layer is open', async () => {
    const sent = await openQuestion(submitRoute(failingOnce(noResponse, () => resultAnswer())));

    await userEvent.fill(field(), 'resilient');
    const lookupLayer = document.createElement('div');
    lookupLayer.setAttribute('data-lookup-layer', '');
    document.body.append(lookupLayer);
    try {
      (document.activeElement as HTMLElement | null)?.blur();
      await userEvent.keyboard('{Enter}');
      expect(submits(sent)).toHaveLength(0);
    } finally {
      lookupLayer.remove();
    }

    field().focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    expect(field()).toHaveFocus();

    const lookupDuringOutcome = document.createElement('div');
    lookupDuringOutcome.setAttribute('data-lookup-layer', '');
    document.body.append(lookupDuringOutcome);
    try {
      await userEvent.keyboard('{Enter}');
      expect(submits(sent)).toHaveLength(1);
    } finally {
      lookupDuringOutcome.remove();
    }

    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    const [first, second] = submits(sent);
    expect(second.body).toEqual(first.body);
  });

  it('replays example on Shift+Enter in input without submitting, blurs on Escape, then enables e/arrows/w/i', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion(
      (request) =>
        request.path === '/api/media/playback'
          ? json(200, {
              data: { url: 'https://audio.test/spell.mp3', expiresAt: '', durationMs: 1 },
            })
          : undefined,
      submitRoute(() => resultAnswer({ round: 3 })),
    );

    const input = field();
    await userEvent.fill(input, 'resil');
    input.focus();

    // Shift+Enter inside the input plays the example without submitting or leaving the input.
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/spell.mp3'));
    expect(submits(sent)).toHaveLength(0);
    expect(input).toHaveFocus();

    // Shift+Escape inside the input does not exit Spell.
    await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
    expect(router.replace).not.toHaveBeenCalled();

    // Bare Escape blurs the input while staying on Spell.
    await userEvent.keyboard('{Escape}');
    expect(input).not.toHaveFocus();
    expect(router.replace).not.toHaveBeenCalled();

    // Outside the input: ArrowRight / ArrowLeft switch examples, e replays, w opens select-words, i refocuses input.
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByText('2 / 2')).toBeVisible();
    expect(await screen.findByText('Example 2 of 2')).toBeVisible();
    expect(input).toHaveValue('resil');

    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(await screen.findByText('Example 1 of 2')).toBeVisible();

    await userEvent.keyboard('e');
    await waitFor(() =>
      expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(2),
    );

    await userEvent.keyboard('w');
    expect(openSelectionTool).toHaveBeenCalledOnce();
    expect(openSelectionTool).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: screen.getByRole('button', { name: 'Select words for lookup' }),
        context: expect.objectContaining({
          kind: 'example',
          lookup: { kind: 'spell-example', cardId: 'card-1', exampleId: 'example-1' },
        }),
      }),
    );

    await userEvent.keyboard('i');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('resil');

    // Once locked after submitting, i does not refocus the read-only input.
    await userEvent.fill(input, 'resilient');
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(input).not.toHaveFocus();
    await userEvent.keyboard('i');
    expect(input).not.toHaveFocus();
  });

  it('exits Spell on Shift+Escape after blurring input and pauses shortcuts during overlays or modifiers', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion((request) =>
      request.path === '/api/media/playback'
        ? json(200, {
            data: { url: 'https://audio.test/spell-guard.mp3', expiresAt: '', durationMs: 1 },
          })
        : undefined,
    );
    const input = field();
    input.blur();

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
        await userEvent.keyboard('e');
        await userEvent.keyboard('{ArrowRight}');
        await userEvent.keyboard('w');
        await userEvent.keyboard('i');
        await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
        expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(0);
        expect(screen.getByText('1 / 2')).toBeVisible();
        expect(openSelectionTool).not.toHaveBeenCalled();
        expect(input).not.toHaveFocus();
        expect(router.replace).not.toHaveBeenCalled();
      } finally {
        overlay.remove();
      }
    }

    fireEvent.keyDown(document.body, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'ArrowRight', metaKey: true });
    fireEvent.keyDown(document.body, { key: 'w', altKey: true });
    fireEvent.keyDown(document.body, { key: 'i', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'Escape', shiftKey: true, ctrlKey: true });
    expect(sent.filter((r) => r.path === '/api/media/playback')).toHaveLength(0);
    expect(screen.getByText('1 / 2')).toBeVisible();
    expect(openSelectionTool).not.toHaveBeenCalled();
    expect(input).not.toHaveFocus();
    expect(router.replace).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    expect(router.replace).not.toHaveBeenCalled();

    await userEvent.keyboard('{Shift>}{Escape}{/Shift}');
    expect(peekVocabularyReturn()).toEqual({ focus: '[data-review-mode="spell"]' });
    expect(router.replace).toHaveBeenCalledWith('/vocabulary');
  });

  it('ignores Escape and Shift+Enter in Your answer during active IME composition', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion((request) =>
      request.path === '/api/media/playback'
        ? json(200, {
            data: { url: 'https://audio.test/spell-ime.mp3', expiresAt: '', durationMs: 1 },
          })
        : undefined,
    );

    const input = field();
    input.focus();
    expect(input).toHaveFocus();

    const escapeDuringIme = new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(escapeDuringIme);
    expect(escapeDuringIme.defaultPrevented).toBe(false);
    expect(input).toHaveFocus();

    const shiftEnterDuringIme = new KeyboardEvent('keydown', {
      key: 'Enter',
      shiftKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(shiftEnterDuringIme);
    expect(shiftEnterDuringIme.defaultPrevented).toBe(false);
    expect(sent.filter((request) => request.path === '/api/media/playback')).toHaveLength(0);
    expect(input).toHaveFocus();
  });

  it('does not steal focus on mount when an open dialog overlay is mounted', async () => {
    const fineSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(pointer: fine)',
          media: query,
        }) as MediaQueryList,
    );
    const overlay = document.createElement('section');
    overlay.setAttribute('role', 'dialog');
    const overlayButton = document.createElement('button');
    overlayButton.type = 'button';
    overlayButton.textContent = 'Overlay control';
    overlay.append(overlayButton);
    document.body.append(overlay);
    overlayButton.focus();
    try {
      await openQuestion();
      expect(overlayButton).toHaveFocus();
      expect(field()).not.toHaveFocus();
    } finally {
      overlay.remove();
      fineSpy.mockRestore();
    }
  });

  it('synchronously unlocks both speech audio slots and sets playback audioSession on Submit, empty Submit, Enter, offline Retry, and 503 Retry', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      const assertUnlockedThenPlays = async (
        pending: ReturnType<typeof deferredResponse>,
        [slot0, slot1]: [FakeSpeech, FakeSpeech],
        trigger: () => void,
        verdict = resultAnswer({ round: 3 }),
      ) => {
        fakeSession.session.type = 'auto';
        trigger();
        expect(slot0.playCalls).toEqual(['']);
        expect(slot0.pauseCount).toBe(1);
        expect(slot1.playCalls).toEqual(['']);
        expect(slot1.pauseCount).toBe(1);
        expect(fakeSession.session.type).toBe('playback');
        await act(async () => {
          pending.resolve(verdict);
          await Promise.resolve();
        });
        await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-1.mp3'));
        cleanup();
        cancelReviewAutoAdvance({ stopAudio: true });
        stopSpeech();
      };

      // 1. Typed Submit button click
      let slots = installDualSpeechSlots();
      const clickPending = deferredResponse();
      await openQuestion(
        submitRoute(() => clickPending.promise),
        cardWordUrlRoute(),
      );
      await userEvent.fill(field(), 'resilient');
      await assertUnlockedThenPlays(clickPending, slots, () => {
        fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      });

      // 2. Empty Submit button click
      slots = installDualSpeechSlots();
      const emptyPending = deferredResponse();
      await openQuestion(
        submitRoute(() => emptyPending.promise),
        cardWordUrlRoute(),
      );
      await assertUnlockedThenPlays(
        emptyPending,
        slots,
        () => {
          fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
        },
        resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
      );

      // 3. Enter submit from page/input
      slots = installDualSpeechSlots();
      const enterPending = deferredResponse();
      await openQuestion(
        submitRoute(() => enterPending.promise),
        cardWordUrlRoute(),
      );
      await userEvent.fill(field(), 'resilient');
      field().blur();
      await assertUnlockedThenPlays(enterPending, slots, () => {
        fireEvent.keyDown(document.body, { key: 'Enter' });
      });

      // 4. Offline Retry via button click and via Enter from read-only input
      for (const mode of ['button', 'enter'] as const) {
        const retryPending = deferredResponse();
        let attempt = 0;
        await openQuestion(
          submitRoute(() => {
            attempt += 1;
            return attempt === 1 ? noResponse() : retryPending.promise;
          }),
          cardWordUrlRoute(),
        );
        await answer('resilient');
        expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();

        slots = installDualSpeechSlots();
        await assertUnlockedThenPlays(retryPending, slots, () => {
          if (mode === 'button') {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
          } else {
            field().focus();
            fireEvent.keyDown(field(), { key: 'Enter' });
          }
        });
      }

      // 5. 503 failure toast Retry
      const toastPending = deferredResponse();
      let toastAttempt = 0;
      await openQuestion(
        submitRoute(() => {
          toastAttempt += 1;
          return toastAttempt === 1
            ? json(503, errorBody('UNAVAILABLE', true))
            : toastPending.promise;
        }),
        cardWordUrlRoute(),
      );
      await answer('resilient');
      expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();

      slots = installDualSpeechSlots();
      await assertUnlockedThenPlays(toastPending, slots, () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
    } finally {
      fakeSession.restore();
    }
  });

  it('auto-plays card-word then currently selected card-example and auto-advances across verdicts, focusing Your answer on fine pointers without auto-playing the new card', async () => {
    const fineSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(pointer: fine)',
          media: query,
        }) as MediaQueryList,
    );
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    const cards = [
      {
        question: spellQuestion({ cardId: 'card-1', meaningZh: '第一题' }),
        typed: 'resilient',
        switchToSecond: false,
        expectedExampleId: 'example-1',
        verdict: () => resultAnswer({ round: 3 }),
        banner: 'Correct · Next review in 4 days',
      },
      {
        question: spellQuestion({ cardId: 'card-2', meaningZh: '第二题' }),
        typed: 'resiliant',
        switchToSecond: true,
        expectedExampleId: 'example-2',
        verdict: () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 1 }),
        banner: 'resilient · Try again in 10 mins',
      },
      {
        question: spellQuestion({ cardId: 'card-3', meaningZh: '第三题' }),
        typed: '',
        switchToSecond: false,
        expectedExampleId: 'example-1',
        verdict: () => resultAnswer({ result: 'incorrect', answer: 'resilient', round: 0 }),
        banner: 'resilient · Try again in 10 mins',
      },
      {
        question: spellQuestion({ cardId: 'card-4', meaningZh: '第四题' }),
        typed: 'resilient',
        switchToSecond: false,
        expectedExampleId: 'example-1',
        verdict: () => resultAnswer({ round: 7 }),
        banner: 'Correct · Complete',
      },
    ];

    try {
      let verdictIndex = 0;
      const sent = await openSpell(
        nextRoute(...cards.map((item) => () => questionAnswer(item.question)), () =>
          noQuestionAnswer(null),
        ),
        submitRoute(() => cards[verdictIndex++].verdict()),
        cardWordUrlRoute(),
      );

      for (const [index, item] of cards.entries()) {
        await screen.findByText(item.question.meaningZh);
        expect(field()).toHaveFocus();
        // Auto-advancing into a new card must not auto-play the new card's example.
        expect(playbackRequests(sent)).toHaveLength(index * 2);

        if (item.switchToSecond) {
          await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
          expect(screen.getByText('2 / 2')).toBeVisible();
        }
        if (item.typed !== '') {
          await userEvent.fill(field(), item.typed);
        }
        await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

        const wordUrl = `https://audio.test/word-${item.question.cardId}.mp3`;
        const exampleUrl = `https://audio.test/ex-${item.question.cardId}-${item.expectedExampleId}.mp3`;
        expect(await screen.findByText(item.banner)).toBeVisible();
        await waitFor(() => expect(speech.src).toBe(wordUrl));
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByText("Audio isn't available right now.")).toBeNull();

        act(() => speech.dispatchEvent(new Event('ended')));
        expect(speech.src).toBe(wordUrl);
        await waitFor(() => expect(speech.src).toBe(exampleUrl), { timeout: 1500 });
        expect(
          playbackRequests(sent)
            .slice(index * 2, index * 2 + 2)
            .map((req) => req.body),
        ).toEqual([
          { kind: 'card-word', cardId: item.question.cardId },
          { kind: 'card-example', cardId: item.question.cardId, exampleId: item.expectedExampleId },
        ]);

        act(() => speech.dispatchEvent(new Event('ended')));
        const nextText = cards[index + 1]?.question.meaningZh ?? 'No reviews due.';
        expect(await screen.findByText(nextText, {}, { timeout: 1500 })).toBeVisible();
      }
      expect(nextRequests(sent)).toHaveLength(cards.length + 1);
    } finally {
      fineSpy.mockRestore();
    }
  });

  it('interrupts auto-playback, aborts in-flight fetches, and advances immediately on Next or Enter (including from the read-only input)', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const pendingWord2 = deferredResponse();
    const pendingExample5 = deferredResponse();

    const sent = await openSpell(
      spellDeck(
        ['card-1', '打断1-词播中'],
        ['card-2', '打断2-词请求中'],
        ['card-3', '打断3-间隔等待'],
        ['card-4', '打断4-例句播中'],
        ['card-5', '打断5-例句请求中'],
        ['card-6', '打断6-兜底等待'],
      ),
      submitRoute(() => resultAnswer({ round: 3 })),
      cardWordUrlRoute((body) => {
        if (body.cardId === 'card-2' && body.kind === 'card-word') {
          return pendingWord2.promise;
        }
        if (body.cardId === 'card-5' && body.kind === 'card-example') {
          return pendingExample5.promise;
        }
        if (body.cardId === 'card-6') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        return undefined;
      }),
    );

    // 1. Pressing Enter while focus stays in read-only input during card-word playback advances immediately.
    await screen.findByText('打断1-词播中');
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    expect(field()).toHaveFocus();
    expect(field()).toHaveAttribute('readonly');
    const pauses1 = speech.pauseCount;

    await userEvent.keyboard('{Enter}');
    await screen.findByText('打断2-词请求中');
    expect(speech.pauseCount).toBeGreaterThan(pauses1);
    expect(
      playbackRequests(sent).filter((r) => (r.body as { cardId: string }).cardId === 'card-1'),
    ).toHaveLength(1);

    // 2. Clicking Next while card-word fetch is in flight aborts fetch and advances immediately.
    await answer('resilient');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await waitFor(() => expect(lastPlaybackSignal()).toBeDefined());
    const signal2 = lastPlaybackSignal();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断3-间隔等待');
    expect(signal2?.aborted).toBe(true);
    await act(async () => {
      pendingWord2.resolve(
        json(200, {
          data: { url: 'https://audio.test/word-card-2.mp3', expiresAt: futureExpiry() },
        }),
      );
      await Promise.resolve();
    });
    expect(speech.src).not.toBe('https://audio.test/word-card-2.mp3');

    // 3. Pressing Enter from read-only input during 300 ms gap cancels timer and advances immediately.
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-3.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await userEvent.keyboard('{Enter}');
    await screen.findByText('打断4-例句播中');
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
    });
    expect(
      playbackRequests(sent).filter(
        (r) =>
          (r.body as { cardId: string }).cardId === 'card-3' &&
          (r.body as { kind: string }).kind === 'card-example',
      ),
    ).toHaveLength(0);

    // 4. Clicking Next while card-example is playing pauses audio and advances immediately.
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-4.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-4-example-1.mp3'), {
      timeout: 1500,
    });
    const pauses4 = speech.pauseCount;
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('打断5-例句请求中');
    expect(speech.pauseCount).toBeGreaterThan(pauses4);

    // 5. Pressing Enter while card-example fetch is in flight aborts fetch and advances immediately.
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-5.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(
      () =>
        expect(
          playbackRequests(sent).some(
            (r) =>
              (r.body as { cardId: string }).cardId === 'card-5' &&
              (r.body as { kind: string }).kind === 'card-example',
          ),
        ).toBe(true),
      { timeout: 1500 },
    );
    const signal5 = lastPlaybackSignal();
    await userEvent.keyboard('{Enter}');
    await screen.findByText('打断6-兜底等待');
    expect(signal5?.aborted).toBe(true);
    await act(async () => {
      pendingExample5.resolve(
        json(200, {
          data: { url: 'https://audio.test/ex-card-5-example-1.mp3', expiresAt: futureExpiry() },
        }),
      );
      await Promise.resolve();
    });
    expect(speech.src).not.toBe('https://audio.test/ex-card-5-example-1.mp3');

    // 6. Pressing Enter during the 1.5 s fallback wait advances immediately to No reviews due.
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await waitFor(() =>
      expect(
        playbackRequests(sent).filter((r) => (r.body as { cardId: string }).cardId === 'card-6'),
      ).toHaveLength(2),
    );
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(7);
  });

  it('cancels auto-playback and auto-advance on manual playback, example switching, word lookup, blank selection, and Select words', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    let failFirstExampleForCard4 = true;

    const sent = await openSpell(
      spellDeck(
        ['card-1', '重听按钮取消'],
        ['card-2', 'ShiftEnter取消'],
        ['card-3', 'e键取消'],
        ['card-4', '错误行Retry取消'],
        ['card-5', '切例句按钮取消'],
        ['card-6', '方向键切例句取消'],
        ['card-7', '点词查词取消'],
        ['card-8', '跨空选词取消'],
        ['card-9', '选词按钮取消'],
        ['card-10', 'w键选词取消'],
        ['card-11', '横滑切例句取消'],
      ),
      submitRoute(() => resultAnswer({ round: 3 })),
      cardWordUrlRoute((body) => {
        if (body.cardId === 'card-4' && body.kind === 'card-example' && failFirstExampleForCard4) {
          failFirstExampleForCard4 = false;
          return json(503, errorBody('UNAVAILABLE', true));
        }
        return undefined;
      }),
    );

    const stayCheck = async (meaning: string, expectedNextCount: number) => {
      await act(async () => {
        await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText(meaning)).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(expectedNextCount);
    };

    // 1. Clicking Play example while card-word is playing hands over to manual playback and cancels auto-advance.
    await screen.findByText('重听按钮取消');
    // Pre-submit switching keeps manual Play example playing.
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'));
    const preSwitchPauses = speech.pauseCount;
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(speech.pauseCount).toBe(preSwitchPauses);
    await userEvent.click(screen.getByRole('button', { name: 'Previous example' }));

    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await stayCheck('重听按钮取消', 1);

    // 2. Pressing Shift+Enter inside the read-only input during the 300 ms gap cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('ShiftEnter取消');
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-2.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(field()).toHaveFocus();
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-2-example-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await stayCheck('ShiftEnter取消', 2);

    // 3. Pressing `e` (after Escape) while card-word is playing cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('e键取消');
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-3.mp3'));
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('e');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-3-example-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await stayCheck('e键取消', 3);

    // 4. Clicking Retry on SpeechFailureRow during auto-playback cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('错误行Retry取消');
    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    expect(await screen.findByText("Audio isn't available right now.")).toBeVisible();
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-4.mp3'));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-4-example-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await stayCheck('错误行Retry取消', 4);

    // 5. Clicking Next example stops auto-playback and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('切例句按钮取消');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-5.mp3'));
    const pauses5 = speech.pauseCount;
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(speech.pauseCount).toBeGreaterThan(pauses5);
    expect(screen.getByText('2 / 2')).toBeVisible();
    await stayCheck('切例句按钮取消', 5);

    // 6. Pressing ArrowRight (after Escape) stops auto-playback and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('方向键切例句取消');
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-6.mp3'));
    const pauses6 = speech.pauseCount;
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{ArrowRight}');
    expect(speech.pauseCount).toBeGreaterThan(pauses6);
    expect(screen.getByText('2 / 2')).toBeVisible();
    await stayCheck('方向键切例句取消', 6);

    // 7. Tapping a word to look up stops auto-playback and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('点词查词取消');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-7.mp3'));
    const pauses7 = speech.pauseCount;
    const group7 = screen.getByRole('group', { name: 'Examples' });
    await userEvent.click(within(group7).getByText('city'));
    expect(speech.pauseCount).toBeGreaterThan(pauses7);
    expect(lookUp).toHaveBeenCalledOnce();
    await stayCheck('点词查词取消', 7);

    // 8. Selecting across the blank shows the blank toast, stops auto-playback, and cancels auto-advance.
    lookUp.mockReset();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('跨空选词取消');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-8.mp3'));
    const pauses8 = speech.pauseCount;
    const group8 = screen.getByRole('group', { name: 'Examples' });
    const before = within(group8).getByText('A').firstChild as Node;
    const after = within(group8).getByText('city').firstChild as Node;
    field().blur();
    window.getSelection()?.setBaseAndExtent(before, 0, after, 4);
    document.dispatchEvent(new PointerEvent('pointerup'));
    expect(await screen.findByText('Select words on one side of the blank.')).toBeVisible();
    expect(lookUp).not.toHaveBeenCalled();
    expect(speech.pauseCount).toBeGreaterThan(pauses8);
    window.getSelection()?.removeAllRanges();
    await stayCheck('跨空选词取消', 8);

    // 9. Clicking Select words stops auto-playback and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('选词按钮取消');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-9.mp3'));
    const pauses9 = speech.pauseCount;
    await userEvent.click(screen.getByRole('button', { name: 'Select words for lookup' }));
    expect(speech.pauseCount).toBeGreaterThan(pauses9);
    expect(openSelectionTool).toHaveBeenCalledOnce();
    await stayCheck('选词按钮取消', 9);

    // 10. Pressing `w` (after Escape) stops auto-playback and cancels auto-advance.
    openSelectionTool.mockReset();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('w键选词取消');
    await userEvent.fill(field(), 'resilient');
    field().focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-10.mp3'));
    const pauses10 = speech.pauseCount;
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('w');
    expect(speech.pauseCount).toBeGreaterThan(pauses10);
    expect(openSelectionTool).toHaveBeenCalledOnce();
    await stayCheck('w键选词取消', 10);

    // 11. Horizontal swipe on Examples stops auto-playback and cancels auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('横滑切例句取消');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-11.mp3'));
    const pauses11 = speech.pauseCount;
    const examples11 = screen.getByRole('group', { name: 'Examples' });
    fireEvent.pointerDown(examples11, { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(examples11, { clientX: 100, clientY: 105 });
    expect(speech.pauseCount).toBeGreaterThan(pauses11);
    expect(screen.getByText('2 / 2')).toBeVisible();
    await stayCheck('横滑切例句取消', 11);
  });

  it('degrades silently on word/example audio failures and cancels auto-advance on 401/403 access errors', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    const sent = standIn(
      fetchMock,
      spellDeck(
        ['card-503', '词503'],
        ['card-404', '词404'],
        ['card-blocked', '词播放拒绝'],
        ['card-ex-fail', '仅例句失败'],
        ['card-both-fail', '两段均失败'],
      ),
      submitRoute(() => resultAnswer({ round: 3 })),
      cardWordUrlRoute((body) => {
        if (body.cardId === 'card-503' && body.kind === 'card-word') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        if (body.cardId === 'card-404' && body.kind === 'card-word') {
          return json(404, errorBody('NOT_FOUND'));
        }
        if (body.cardId === 'card-ex-fail' && body.kind === 'card-example') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        if (body.cardId === 'card-both-fail') {
          return json(503, errorBody('UNAVAILABLE', true));
        }
        return undefined;
      }),
    );
    const { queryClient: client } = renderWithCache(reviewPage('spell'));

    // Word 503 and 404 skip straight to example silently.
    for (const item of [
      { meaning: '词503', cardId: 'card-503', next: '词404' },
      { meaning: '词404', cardId: 'card-404', next: '词播放拒绝' },
    ]) {
      await screen.findByText(item.meaning);
      await answer('resilient');
      await waitFor(() =>
        expect(speech.src).toBe(`https://audio.test/ex-${item.cardId}-example-1.mp3`),
      );
      expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(
        client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: item.cardId })),
      ).toBeUndefined();
      act(() => speech.dispatchEvent(new Event('ended')));
      expect(await screen.findByText(item.next, {}, { timeout: 1500 })).toBeVisible();
    }

    // play() rejection on word skips straight to example silently.
    speech.nextPlayError = new DOMException('NotAllowedError', 'NotAllowedError');
    await answer('resilient');
    await waitFor(() =>
      expect(speech.src).toBe('https://audio.test/ex-card-blocked-example-1.mp3'),
    );
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('仅例句失败', {}, { timeout: 1500 })).toBeVisible();

    // Word ends + example fails -> waits 300 ms and auto-advances silently.
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-ex-fail.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('两段均失败', {}, { timeout: 1500 })).toBeVisible();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();

    // Both fail -> stays past 300 ms, then auto-advances after ~1.5 s silently.
    await answer('resilient');
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 200));
    });
    expect(screen.getByText('两段均失败')).toBeVisible();
    expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    expect(
      await screen.findByText(
        'No reviews due.',
        {},
        { timeout: REVIEW_AUTO_FALLBACK_DELAY_MS + 1000 },
      ),
    ).toBeVisible();
    expect(
      playbackRequests(sent).filter(
        (r) => (r.body as { cardId: string }).cardId === 'card-both-fail',
      ),
    ).toHaveLength(2);

    // 401 UNAUTHENTICATED on word and 403 NOT_A_MEMBER on example cancel auto-advance.
    const accessCases = [
      {
        status: 401 as const,
        code: 'UNAUTHENTICATED',
        failKind: 'card-word',
        callback: 'openSignIn' as const,
        waitMs: REVIEW_AUTO_FALLBACK_DELAY_MS + 150,
      },
      {
        status: 403 as const,
        code: 'NOT_A_MEMBER',
        failKind: 'card-example',
        callback: 'accessChanged' as const,
        waitMs: REVIEW_AUTO_STEP_DELAY_MS + 150,
      },
    ];
    for (const item of accessCases) {
      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      stopSpeech();
      const access = {
        renewSession: vi.fn(() => Promise.resolve(false)),
        openSignIn: vi.fn(),
        accessChanged: vi.fn(),
      };
      const accessSpeech = new FakeSpeech();
      setSpeechElementFactory(() => accessSpeech);
      const accessSent = standIn(
        fetchMock,
        nextRoute(
          () =>
            questionAnswer(spellQuestion({ cardId: `card-${item.status}`, meaningZh: '权限校验' })),
          () => noQuestionAnswer(null),
        ),
        submitRoute(() => resultAnswer({ round: 3 })),
        cardWordUrlRoute((body) =>
          body.kind === item.failKind ? json(item.status, errorBody(item.code)) : undefined,
        ),
      );
      renderWithCache(reviewPage('spell'), access);
      await screen.findByText('权限校验');
      await answer('resilient');
      if (item.failKind === 'card-example') {
        await waitFor(() =>
          expect(accessSpeech.src).toBe(`https://audio.test/word-card-${item.status}.mp3`),
        );
        act(() => accessSpeech.dispatchEvent(new Event('ended')));
      }
      await waitFor(() => expect(access[item.callback]).toHaveBeenCalledOnce(), { timeout: 1500 });
      await act(async () => {
        await new Promise((done) => setTimeout(done, item.waitMs));
      });
      expect(screen.getByText('权限校验')).toBeVisible();
      expect(nextRequests(accessSent)).toHaveLength(1);
      expect(screen.queryByText("Audio isn't available right now.")).toBeNull();
    }
  });

  it('does not auto-play or auto-advance on 409, 404, offline, 500, 503, access error, or leaving while submit is in flight', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);

    // 500, 503, offline on one question
    let step = 0;
    const retries: Array<() => Response> = [
      () => json(500, errorBody('INTERNAL', true)),
      () => json(503, errorBody('UNAVAILABLE', true)),
      () => noResponse(),
    ];
    const sent = await openQuestion(
      submitRoute(() => retries[step++]()),
      cardWordUrlRoute(),
    );
    await answer('resilient');
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText("Couldn't save your answer.")).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('Not saved. Reconnect to check the result.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
    });
    expect(nextRequests(sent)).toHaveLength(1);
    expect(playbackRequests(sent)).toHaveLength(0);
    cleanup();

    // 409 CONFLICT
    const sentConflict = await openQuestion(
      submitRoute(() => json(409, errorBody('CONFLICT'))),
      cardWordUrlRoute(),
    );
    await answer('resilient');
    expect(await screen.findByText('This word changed on another device.')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 100));
    });
    expect(nextRequests(sentConflict)).toHaveLength(1);
    expect(playbackRequests(sentConflict)).toHaveLength(0);
    cleanup();

    // 404 NOT_FOUND
    const sentDeleted = await openSpell(
      nextRoute(
        () => questionAnswer(spellQuestion()),
        () => noQuestionAnswer(null),
      ),
      submitRoute(() => json(404, errorBody('NOT_FOUND'))),
      cardWordUrlRoute(),
    );
    await screen.findByText(MEANING);
    await answer('resilient');
    expect(await screen.findByText('No reviews due.')).toBeVisible();
    expect(playbackRequests(sentDeleted)).toHaveLength(0);
    cleanup();

    // 403 access error on submit
    const access = {
      renewSession: vi.fn(() => Promise.resolve(false)),
      openSignIn: vi.fn(),
      accessChanged: vi.fn(),
    };
    const sentAccess = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(spellQuestion())),
      submitRoute(() => json(403, errorBody('NOT_A_MEMBER'))),
      cardWordUrlRoute(),
    );
    renderWithCache(reviewPage('spell'), access);
    await screen.findByText(MEANING);
    await answer('resilient');
    await waitFor(() => expect(access.accessChanged).toHaveBeenCalledOnce());
    expect(playbackRequests(sentAccess)).toHaveLength(0);
    cleanup();

    // Leaving Spell while submit is in flight
    const pendingSubmit = deferredResponse();
    const sentLeft = standIn(
      fetchMock,
      nextRoute(() => questionAnswer(spellQuestion())),
      submitRoute(() => pendingSubmit.promise),
      cardWordUrlRoute(),
    );
    renderWithCache(leaveableReviewPage('spell'));
    await screen.findByText(MEANING);
    await answer('resilient');
    await waitFor(() => expect(submits(sentLeft)).toHaveLength(1));
    await leaveAndSettle(pendingSubmit.resolve, resultAnswer({ round: 3 }));
    expect(playbackRequests(sentLeft)).toHaveLength(0);
    expect(speech.src).toBe('');
  });

  it('stops audio, aborts in-flight fetch, and cancels auto-advance on Close, Shift+Escape, unmount, pagehide, and sign-out', async () => {
    const verifyCleanup = async (
      phase: 'playing' | 'inflight' | 'gap' | 'post-example-wait',
      trigger: 'close' | 'shift-escape' | 'unmount' | 'pagehide' | 'signout',
    ) => {
      const speech = new FakeSpeech();
      setSpeechElementFactory(() => speech);
      const pending = deferredResponse();

      const sent = standIn(
        fetchMock,
        spellDeck(['card-1', '清理测试']),
        submitRoute(() => resultAnswer({ round: 3 })),
        cardWordUrlRoute(() => (phase === 'inflight' ? pending.promise : undefined)),
      );

      const { queryClient: client } = renderWithCache(leaveableReviewPage('spell'));
      await screen.findByText('清理测试');
      await answer('resilient');
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();

      if (phase === 'inflight') {
        await waitFor(() => expect(lastPlaybackSignal()).toBeDefined());
      } else {
        await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
      }
      if (phase === 'gap') {
        act(() => speech.dispatchEvent(new Event('ended')));
      } else if (phase === 'post-example-wait') {
        act(() => speech.dispatchEvent(new Event('ended')));
        await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'), {
          timeout: 1500,
        });
        act(() => speech.dispatchEvent(new Event('ended')));
      }

      const signal = lastPlaybackSignal();
      const pausesBefore = speech.pauseCount;
      const playbacksBefore = playbackRequests(sent).length;

      if (trigger === 'close') {
        await userEvent.click(
          screen.getByRole('button', { name: 'Close review and return to Vocabulary' }),
        );
      } else if (trigger === 'shift-escape') {
        field().blur();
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

      expect(speech.pauseCount).toBeGreaterThan(pausesBefore);
      if (phase === 'inflight') {
        expect(signal?.aborted).toBe(true);
        await act(async () => {
          pending.resolve(
            json(200, {
              data: { url: 'https://audio.test/word-card-1.mp3', expiresAt: futureExpiry() },
            }),
          );
          await Promise.resolve();
        });
        expect(speech.src).toBe('');
      }
      if (trigger === 'signout') {
        expect(
          client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: 'card-1' })),
        ).toBeUndefined();
      }
      if (phase === 'gap' || phase === 'post-example-wait') {
        await act(async () => {
          await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 120));
        });
        expect(playbackRequests(sent)).toHaveLength(playbacksBefore);
        expect(nextRequests(sent)).toHaveLength(1);
      }

      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      stopSpeech();
    };

    for (const trigger of ['close', 'shift-escape', 'unmount', 'pagehide', 'signout'] as const) {
      await verifyCleanup('playing', trigger);
      await verifyCleanup('inflight', trigger);
    }
    for (const trigger of ['close', 'unmount', 'pagehide', 'signout'] as const) {
      await verifyCleanup('gap', trigger);
      await verifyCleanup('post-example-wait', trigger);
    }
  });

  it('preserves manual Play example and suppresses auto-advance when triggered while submit is in flight', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const pendingSubmit = deferredResponse();
    const sent = await openSpell(
      spellDeck(['card-1', '提交中重听'], ['card-2', '下一题']),
      submitRoute(() => pendingSubmit.promise),
      cardWordUrlRoute(),
    );
    await screen.findByText('提交中重听');

    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));

    await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3'));
    const pausesBefore = speech.pauseCount;
    const playbacksBefore = playbackRequests(sent).length;

    await act(async () => {
      pendingSubmit.resolve(resultAnswer({ round: 3 }));
      await Promise.resolve();
    });
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    expect(speech.src).toBe('https://audio.test/ex-card-1-example-1.mp3');
    expect(speech.pauseCount).toBe(pausesBefore);
    expect(playbackRequests(sent)).toHaveLength(playbacksBefore);

    act(() => speech.dispatchEvent(new Event('ended')));
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(screen.getByText('提交中重听')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(1);
  });

  it('suppresses auto-playback and auto-advance when word lookup or Select words happens while submit is in flight', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const pendingLookupSubmit = deferredResponse();
    const pendingSelectionSubmit = deferredResponse();
    let submitCount = 0;
    const sent = await openSpell(
      spellDeck(['card-1', '提交中查词'], ['card-2', '提交中选词']),
      submitRoute(() => {
        submitCount += 1;
        return submitCount === 1 ? pendingLookupSubmit.promise : pendingSelectionSubmit.promise;
      }),
      cardWordUrlRoute(),
    );

    const resolveAndExpectSuppressed = async (
      pending: ReturnType<typeof deferredResponse>,
      meaning: string,
      expectedNextCount: number,
    ) => {
      await act(async () => {
        pending.resolve(resultAnswer({ round: 3 }));
        await Promise.resolve();
      });
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await act(async () => {
        await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
      });
      expect(playbackRequests(sent)).toHaveLength(0);
      expect(speech.src).toBe('');
      expect(screen.getByText(meaning)).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(expectedNextCount);
    };

    // 1. Word lookup while submit is in flight suppresses auto-playback and auto-advance.
    await screen.findByText('提交中查词');
    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Examples' })).getByText('city'),
    );
    expect(lookUp).toHaveBeenCalledOnce();
    await resolveAndExpectSuppressed(pendingLookupSubmit, '提交中查词', 1);

    // 2. Opening Select words while submit is in flight suppresses auto-playback and auto-advance.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('提交中选词');
    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'Select words for lookup' }));
    expect(openSelectionTool).toHaveBeenCalledOnce();
    await resolveAndExpectSuppressed(pendingSelectionSubmit, '提交中选词', 2);
  });

  it('cancels auto-advance on in-flight example switch and plays the example selected at submit time when uninterrupted', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const pendingFirst = deferredResponse();
    const pendingSecond = deferredResponse();
    let submitCount = 0;
    const sent = await openSpell(
      spellDeck(['card-1', '先切例句再提交'], ['card-2', '提交中切例句']),
      submitRoute(() => {
        submitCount += 1;
        return submitCount === 1 ? pendingFirst.promise : pendingSecond.promise;
      }),
      cardWordUrlRoute(),
    );

    // 1. Switching example BEFORE submit plays the selected example (example-2) when resolved.
    await screen.findByText('先切例句再提交');
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(screen.getByText('2 / 2')).toBeVisible();
    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(1));
    await act(async () => {
      pendingFirst.resolve(resultAnswer({ round: 3 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-1.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-1-example-2.mp3'), {
      timeout: 1500,
    });
    act(() => speech.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('提交中切例句', {}, { timeout: 1500 })).toBeVisible();

    // 2. Switching example WHILE submit is in flight cancels auto-playback and auto-advance.
    const playbacksAfterFirst = playbackRequests(sent).length;
    await answer('resilient');
    await waitFor(() => expect(submits(sent)).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(screen.getByText('2 / 2')).toBeVisible();
    await act(async () => {
      pendingSecond.resolve(resultAnswer({ round: 3 }));
      await Promise.resolve();
    });
    expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
    await act(async () => {
      await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
    });
    expect(playbackRequests(sent)).toHaveLength(playbacksAfterFirst);
    expect(screen.getByText('提交中切例句')).toBeVisible();
    expect(nextRequests(sent)).toHaveLength(2);
  });

  it('suppresses auto-playback and auto-advance while an overlay is already open or opens before advancing', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openSpell(
      spellDeck(['card-1', '浮层已开提交'], ['card-2', '浮层中途打开']),
      submitRoute(() => resultAnswer({ round: 3 })),
      cardWordUrlRoute(),
    );

    // 1. Submitting while a lookup layer is already open displays the result without auto-play/advance.
    await screen.findByText('浮层已开提交');
    const lookupLayer = document.createElement('div');
    lookupLayer.setAttribute('data-lookup-layer', '');
    document.body.append(lookupLayer);
    try {
      await answer('resilient');
      expect(await screen.findByText('Correct · Next review in 4 days')).toBeVisible();
      await act(async () => {
        await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
      });
      expect(playbackRequests(sent)).toHaveLength(0);
      expect(speech.src).toBe('');
      expect(screen.getByText('浮层已开提交')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(1);
    } finally {
      lookupLayer.remove();
    }

    // 2. Opening a dialog overlay before auto-advance fires prevents advancing underneath the overlay.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('浮层中途打开');
    await answer('resilient');
    await waitFor(() => expect(speech.src).toBe('https://audio.test/word-card-2.mp3'));
    act(() => speech.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(speech.src).toBe('https://audio.test/ex-card-2-example-1.mp3'), {
      timeout: 1500,
    });

    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    try {
      act(() => speech.dispatchEvent(new Event('ended')));
      await act(async () => {
        await new Promise((done) => setTimeout(done, REVIEW_AUTO_STEP_DELAY_MS + 150));
      });
      expect(screen.getByText('浮层中途打开')).toBeVisible();
      expect(nextRequests(sent)).toHaveLength(2);
    } finally {
      dialog.remove();
    }
  });

  it('does not submit or play example on Shift+Enter or Enter inside editable Your answer while a lookup layer is open', async () => {
    const speech = new FakeSpeech();
    setSpeechElementFactory(() => speech);
    const sent = await openQuestion(
      submitRoute(() => resultAnswer({ round: 3 })),
      cardWordUrlRoute(),
    );

    const input = field();
    await userEvent.fill(input, 'resil');
    input.focus();

    const lookupLayer = document.createElement('div');
    lookupLayer.setAttribute('data-lookup-layer', '');
    document.body.append(lookupLayer);
    try {
      await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
      expect(submits(sent)).toHaveLength(0);
      expect(playbackRequests(sent)).toHaveLength(0);
      expect(speech.src).toBe('');

      await userEvent.keyboard('{Enter}');
      expect(submits(sent)).toHaveLength(0);
      expect(playbackRequests(sent)).toHaveLength(0);
      expect(input).toHaveValue('resil');
      expect(input).not.toHaveAttribute('readonly');
    } finally {
      lookupLayer.remove();
    }
  });

  it('seeds verdict audio with zero playback requests, preloads selected example on slot 2 during word playback, and handles partial audio or playback failures', async () => {
    const [slot0, slot1] = installDualSpeechSlots();
    let idx = 0;
    const responses = [
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-typed') }),
      () =>
        resultAnswer({
          result: 'incorrect',
          answer: 'resilient',
          round: 1,
          audio: readyCardAudio('card-empty-ex2'),
        }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-word-only', { exampleIds: [] }) }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-ex-only', { word: false }) }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-word-reject') }),
      () => resultAnswer({ round: 3, audio: readyCardAudio('card-preload-err') }),
    ];
    const sent = await openSpell(
      spellDeck(
        ['card-typed', '拼写预签'],
        ['card-empty-ex2', '拼写空提交例句二'],
        ['card-word-only', '拼写仅词就绪'],
        ['card-ex-only', '拼写仅例句就绪'],
        ['card-word-reject', '拼写词拒播'],
        ['card-preload-err', '拼写预载错'],
      ),
      submitRoute(() => responses[idx++]()),
      cardWordUrlRoute(),
    );

    // 1. Typed submit: 0 /api/media/playback calls, slot 1 preloads example-1 and hands off without reassigning src.
    await screen.findByText('拼写预签');
    await answer('resilient');
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-typed.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-typed-example-1.mp3');
    expect(slot1.playCalls).toEqual(['']);
    expect(playbackRequests(sent)).toHaveLength(0);
    const typedAssignments = slot1.srcAssignments.length;
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-typed-example-1.mp3'),
      { timeout: 1500 },
    );
    expect(slot1.srcAssignments).toHaveLength(typedAssignments);
    expect(playbackRequests(sent)).toHaveLength(0);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 2. Empty submit after switching to example 2: preloads example-2 on slot 1 with 0 fetches.
    await screen.findByText('拼写空提交例句二', {}, { timeout: 1500 });
    await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-empty-ex2.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-empty-ex2-example-2.mp3');
    expect(playbackRequests(sent)).toHaveLength(0);
    const ex2Assignments = slot1.srcAssignments.length;
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-empty-ex2-example-2.mp3'),
      { timeout: 1500 },
    );
    expect(slot1.srcAssignments).toHaveLength(ex2Assignments);
    expect(playbackRequests(sent)).toHaveLength(0);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 3. Only word ready: no example fetch during word playback, falls back after 300 ms.
    await screen.findByText('拼写仅词就绪', {}, { timeout: 1500 });
    await answer('resilient');
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-word-only.mp3'));
    expect(playbackRequests(sent)).toHaveLength(0);
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot0.src).toBe('https://audio.test/ex-card-word-only-example-1.mp3'),
      { timeout: 1500 },
    );
    expect(playbackRequests(sent).map((r) => r.body)).toEqual([
      { kind: 'card-example', cardId: 'card-word-only', exampleId: 'example-1' },
    ]);
    act(() => slot0.dispatchEvent(new Event('ended')));

    // 4. Only examples ready: fetches word, preloads cached example on slot 1 with 0 example fetches.
    await screen.findByText('拼写仅例句就绪', {}, { timeout: 1500 });
    await answer('resilient');
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-ex-only.mp3'));
    expect(slot1.preload).toBe('auto');
    expect(slot1.src).toBe('https://audio.test/ex-card-ex-only-example-1.mp3');
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot1.playCalls).toContain('https://audio.test/ex-card-ex-only-example-1.mp3'),
      { timeout: 1500 },
    );
    expect(playbackRequests(sent).map((r) => r.body)).toEqual([
      { kind: 'card-example', cardId: 'card-word-only', exampleId: 'example-1' },
      { kind: 'card-word', cardId: 'card-ex-only' },
    ]);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 5. Word play() rejection skips straight to preloaded example on slot 1 with 0 fetches.
    await screen.findByText('拼写词拒播', {}, { timeout: 1500 });
    const reqsBeforeReject = playbackRequests(sent).length;
    slot0.nextPlayError = new DOMException('Blocked', 'NotAllowedError');
    await answer('resilient');
    await waitFor(() =>
      expect(slot1.playCalls).toContain('https://audio.test/ex-card-word-reject-example-1.mp3'),
    );
    expect(playbackRequests(sent)).toHaveLength(reqsBeforeReject);
    act(() => slot1.dispatchEvent(new Event('ended')));

    // 6. Preload error on slot 1 degrades silently without interrupting word, then fetches fallback.
    await screen.findByText('拼写预载错', {}, { timeout: 1500 });
    await answer('resilient');
    await waitFor(() => expect(slot0.src).toBe('https://audio.test/word-card-preload-err.mp3'));
    expect(slot1.src).toBe('https://audio.test/ex-card-preload-err-example-1.mp3');
    const slot0Pauses = slot0.pauseCount;
    act(() => slot1.dispatchEvent(new Event('error')));
    expect(slot0.pauseCount).toBe(slot0Pauses);
    expect(slot1.preload).toBe('none');
    expect(slot1.src).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => slot0.dispatchEvent(new Event('ended')));
    await waitFor(
      () => expect(slot0.src).toBe('https://audio.test/ex-card-preload-err-example-1.mp3'),
      { timeout: 1500 },
    );
    act(() => slot0.dispatchEvent(new Event('ended')));
    expect(await screen.findByText('No reviews due.', {}, { timeout: 1500 })).toBeVisible();
  });

  it('aborts and clears slot 2 preload on Next, Enter, Play example, Shift+Enter, e, example switch, lookup, w, leave, pagehide, and sign-out', async () => {
    const triggers = [
      'next',
      'enter',
      'play-example',
      'shift-enter',
      'key-e',
      'switch-example',
      'lookup',
      'key-w',
      'leave',
      'pagehide',
      'signout',
    ] as const;

    for (const trigger of triggers) {
      const [slot0, slot1] = installDualSpeechSlots();
      standIn(
        fetchMock,
        spellDeck([`card-${trigger}`, '拼写中断预载']),
        submitRoute(() => resultAnswer({ round: 3, audio: readyCardAudio(`card-${trigger}`) })),
        cardWordUrlRoute(),
      );
      const { queryClient: client } = renderWithCache(leaveableReviewPage('spell'));
      await screen.findByText('拼写中断预载');
      await userEvent.fill(field(), 'resilient');
      field().focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(slot0.src).toBe(`https://audio.test/word-card-${trigger}.mp3`));
      expect(slot1.preload).toBe('auto');
      expect(slot1.src).toBe(`https://audio.test/ex-card-${trigger}-example-1.mp3`);
      const loadsBefore = slot1.loadCount;

      if (trigger === 'next') {
        await userEvent.click(screen.getByRole('button', { name: 'Next' }));
      } else if (trigger === 'enter') {
        await userEvent.keyboard('{Enter}');
      } else if (trigger === 'play-example') {
        await userEvent.click(screen.getByRole('button', { name: 'Play the full example' }));
      } else if (trigger === 'shift-enter') {
        await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
      } else if (trigger === 'key-e') {
        await userEvent.keyboard('{Escape}');
        await userEvent.keyboard('e');
      } else if (trigger === 'switch-example') {
        await userEvent.click(screen.getByRole('button', { name: 'Next example' }));
      } else if (trigger === 'lookup') {
        await userEvent.click(
          within(screen.getByRole('group', { name: 'Examples' })).getByText('city'),
        );
      } else if (trigger === 'key-w') {
        await userEvent.keyboard('{Escape}');
        await userEvent.keyboard('w');
      } else if (trigger === 'leave') {
        fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
      } else if (trigger === 'pagehide') {
        act(() => window.dispatchEvent(new Event('pagehide')));
      } else {
        act(() => runSignOutCleanups());
      }

      expect(slot1.preload).toBe('none');
      expect(slot1.src).toBe('');
      expect(slot1.removedAttributes).toContain('src');
      expect(slot1.loadCount).toBeGreaterThan(loadsBefore);
      if (trigger === 'signout') {
        expect(
          client.getQueryData(speechQueryKey({ kind: 'card-word', cardId: `card-${trigger}` })),
        ).toBeUndefined();
      }
      cleanup();
      cancelReviewAutoAdvance({ stopAudio: true });
      stopSpeech();
    }
  });
});
