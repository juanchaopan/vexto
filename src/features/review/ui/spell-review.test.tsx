// The Spell review (.docs/design/screens.md, 复习 and Spell, screens 43–45, 48–50, 71–72)
// against stand-ins for the review endpoints: the question with its hidden word, an empty answer,
// right and wrong answers, the next question and the empty state, an answer sent without a
// response, changed on another device, a deleted card, a failed submit with Retry, a failed load,
// lookups beside the blank, the example audio and closing back to Vocabulary.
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
import { setSpeechElementFactory, type SpeechElement } from '../../../lib/ui/speech-audio.ts';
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
  countRequests,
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
  spellQuestion,
  submitRoute,
  submits,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/spell',
  useRouter: () => router,
}));

class FakeSpeech extends EventTarget implements SpeechElement {
  src = '';
  play(): Promise<void> {
    return Promise.resolve();
  }
  pause(): void {}
}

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

  it('asks for an answer before sending anything', async () => {
    const sent = await openQuestion();

    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(await screen.findByText('Enter your answer.')).toBeVisible();
    expect(submits(sent)).toHaveLength(0);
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
});
