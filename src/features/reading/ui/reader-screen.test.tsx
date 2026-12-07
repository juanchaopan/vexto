// The reader and its player (.docs/design/screens.md, 阅读页和播放器) against stand-ins for the
// endpoints and the audio element: the article and its attribution, the highlight following the
// audio's time, playing from a sentence, the speed, the next article of a continuous play, Tap to
// continue, the lock screen controls, failures of the playback address, of the audio while it
// plays and of recording the visit, an article that is gone, and the lookup seam.
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { formatFullDateTime } from '../../../lib/format/time-text.ts';
import { reportArticleGone } from '../../../lib/ui/article-gone.ts';
import { provideGrammar } from '../../../lib/ui/grammar-bridge.ts';
import { provideLookup } from '../../../lib/ui/lookup-bridge.ts';
import {
  dragSelectWords,
  installFakeAudioSession,
  waitSelectionTurn,
} from '../../../lib/ui/testing.ts';
import { dismissToast } from '../../../lib/ui/toast.tsx';
import { DEFAULT_ARTICLE_QUERY } from '../domain/article-query.ts';
import { articleListKey } from './article-api.ts';
import { useArticleListStore } from './article-list-store.ts';
import { open, stepSentence, toggle } from './player.ts';
import { PlayerBar } from './player-bar.tsx';
import { usePlayerStore } from './player-store.ts';
import { ReaderScreen } from './reader-screen.tsx';
import {
  errorBody,
  freshPlayer,
  json,
  listItem,
  readerArticle,
  renderScreen,
  type FakeAudio,
} from './testing.tsx';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => '/articles/a',
  useRouter: () => router,
}));

const fetchMock = vi.spyOn(window, 'fetch');

type Answers = {
  article?: (id: string) => Response;
  playback?: (articleId: string) => Response | Promise<Response>;
  visit?: () => Response;
};

const requests: { method: string; path: string; body: unknown }[] = [];

function playbackAddress(articleId: string) {
  return json(200, {
    data: {
      url: `https://audio.test/${articleId}.mp3`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      durationMs: 9_000,
    },
  });
}

function answer(answers: Answers = {}) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ method, path: url.pathname, body });
    if (url.pathname === '/api/media/playback') {
      const articleId = (body as { articleId: string }).articleId;
      return answers.playback?.(articleId) ?? playbackAddress(articleId);
    }
    if (/^\/api\/articles\/[^/]+\/visit$/.test(url.pathname)) {
      return (
        answers.visit?.() ?? json(200, { data: { lastVisitedAt: '2026-11-22T10:00:00.000Z' } })
      );
    }
    const article = /^\/api\/articles\/([^/]+)$/.exec(url.pathname);
    if (article) {
      return answers.article?.(article[1]) ?? json(200, { data: readerArticle(article[1]) });
    }
    return json(500, errorBody('INTERNAL', true));
  });
}

let audio: FakeAudio;

beforeEach(() => {
  audio = freshPlayer();
  requests.length = 0;
  fetchMock.mockReset();
  router.push.mockReset();
  router.replace.mockReset();
  router.back.mockReset();
  answer();
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => dismissToast());
  cleanup();
});

async function openReader(id = 'a') {
  renderScreen(<ReaderScreen articleId={id} />);
  await screen.findByRole('heading', { level: 1, name: `Lunar dust shields ${id}` });
}

const player = () => screen.getByRole('region', { name: 'Article player' });
const prevSentenceButton = () =>
  within(player()).getByRole('button', { name: 'Previous sentence' });
const nextSentenceButton = () => within(player()).getByRole('button', { name: 'Next sentence' });
const row = (index: number) =>
  document.querySelector<HTMLElement>(`[data-sentence-row="${index}"]`) as HTMLElement;
/** The play button of the article head; the player's own button comes after it. */
const topButton = (name: string) => screen.getAllByRole('button', { name })[0];

function expectPlayerMeta(title: string, progress: string) {
  const titleNode = within(player()).getByText(title);
  const countNode = within(player()).getByText(`· ${progress}`);
  expect(titleNode).toBeVisible();
  expect(countNode).toBeVisible();
  expect(titleNode.parentElement).toBe(countNode.parentElement);
  expect(titleNode.parentElement).toHaveTextContent(`${title} · ${progress}`);
}

async function play() {
  await userEvent.click(topButton('Play article'));
  await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
}

const visitRequest = { method: 'PUT', path: '/api/articles/a/visit', body: undefined };

describe('the article', () => {
  it('shows the head, the sentences, the attribution and the player, and records the visit', async () => {
    await openReader();

    expect(screen.getByText('Inside Adams', { selector: 'header span' })).toBeVisible();
    expect(screen.getByText('History')).toBeVisible();
    expect(screen.getByText('11 words · 1 min listening')).toBeVisible();
    expect(screen.getAllByRole('button', { name: /^Play from sentence \d$/ })).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: /^Analyze sentence \d$/ })).toHaveLength(3);
    expect(document.querySelectorAll('[data-sentence-play][data-inset-focus]')).toHaveLength(3);
    expect(document.querySelectorAll('[data-sentence-grammar][data-inset-focus]')).toHaveLength(3);
    const source = screen.getByRole('contentinfo', { name: 'Source' });
    expect(
      within(source).getByText(
        'Courtesy of the Library of Congress, Inside Adams blog. By Dana Whitfield.',
      ),
    ).toBeVisible();
    const original = within(source).getByRole('link', { name: 'Original' });
    expect(original).toHaveAttribute('href', 'https://news.example.org/a');
    expect(original).toHaveAttribute('target', '_blank');
    const collected = formatFullDateTime(new Date('2026-11-20T09:06:00.000Z'));
    expect(within(source).getByLabelText(`Collected ${collected}`)).toHaveTextContent(collected);
    expectPlayerMeta('Lunar dust shields a', '1/3');
    expect(prevSentenceButton()).toBeDisabled();
    expect(prevSentenceButton().querySelector('[data-icon="chevron-left"]')).not.toBeNull();
    expect(nextSentenceButton()).toBeEnabled();
    expect(nextSentenceButton().querySelector('[data-icon="chevron-right"]')).not.toBeNull();
    expect(screen.getAllByRole('button', { name: 'Play article' })).toHaveLength(2);
    expect(row(0)).not.toHaveAttribute('data-active');
    await waitFor(() => expect(requests).toContainEqual(visitRequest));
  });

  it('starts paragraphs after the first with more space', async () => {
    await openReader();

    expect(row(1).className).not.toContain('mt-[17px]');
    expect(row(2).className).toContain('mt-[17px]');
  });

  it('omits the Original link and keeps the collected time right-aligned when sourceUrl is null', async () => {
    answer({
      article: (id) => json(200, { data: readerArticle(id, { sourceUrl: null }) }),
    });
    await openReader();

    const source = screen.getByRole('contentinfo', { name: 'Source' });
    expect(within(source).getByText('Inside Adams')).toBeVisible();
    expect(
      within(source).getByText(
        'Courtesy of the Library of Congress, Inside Adams blog. By Dana Whitfield.',
      ),
    ).toBeVisible();
    expect(within(source).queryByRole('link', { name: 'Original' })).toBeNull();
    const collected = formatFullDateTime(new Date('2026-11-20T09:06:00.000Z'));
    const time = within(source).getByLabelText(`Collected ${collected}`);
    expect(time).toHaveTextContent(collected);
    expect(time.className).toContain('ml-auto');
  });
});

describe('playing', () => {
  it('fetches the playback address and highlights the sentence the audio is in', async () => {
    await openReader();

    await play();

    expect(requests).toContainEqual({
      method: 'POST',
      path: '/api/media/playback',
      body: { kind: 'article', articleId: 'a' },
    });
    expect(audio.src).toBe('https://audio.test/a.mp3');
    expect(screen.getAllByRole('button', { name: 'Pause article' })).toHaveLength(2);
    expect(row(0)).toHaveAttribute('data-active');

    act(() => audio.moveTo(2.4));
    expect(row(1)).toHaveAttribute('data-active');
    expect(row(0)).not.toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '2/3');

    act(() => audio.moveTo(4.6));
    expect(row(1)).toHaveAttribute('data-active');

    act(() => audio.moveTo(5));
    expect(row(2)).toHaveAttribute('data-active');
  });

  it('pauses and resumes from where it paused', async () => {
    await openReader();
    await play();
    act(() => audio.moveTo(2.5));

    await userEvent.click(within(player()).getByRole('button', { name: 'Pause article' }));
    expect(audio.paused).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Resume article' })).toHaveLength(2);
    expect(row(1)).toHaveAttribute('data-active');
    expect(screen.getByRole('button', { name: 'Resume from sentence 2' })).toBeVisible();

    await userEvent.click(topButton('Resume article'));
    await waitFor(() => expect(audio.paused).toBe(false));
    expect(audio.currentTime).toBe(2.3);
  });

  it('plays continuously from any sentence button without stopping at its end', async () => {
    await openReader();

    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 2' }));
    await waitFor(() => expect(audio.paused).toBe(false));

    expect(audio.currentTime).toBe(2.3);
    expect(row(1)).toHaveAttribute('data-active');
    expect(screen.getAllByRole('button', { name: 'Pause article' })).toHaveLength(2);
    const activeSentenceButton = screen.getByRole('button', {
      name: 'Pause article at sentence 2',
    });
    expect(activeSentenceButton.querySelector('[data-icon="pause"]')).not.toBeNull();
    expect(document.querySelector('[data-icon="square"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Stop sentence/ })).toBeNull();

    // Passing the end of sentence 2 continues into sentence 3 rather than pausing.
    act(() => audio.moveTo(4.9));
    expect(audio.paused).toBe(false);
    expect(row(2)).toHaveAttribute('data-active');
    expect(screen.getByRole('button', { name: 'Pause article at sentence 3' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Play from sentence 2' })).toBeVisible();

    // Ending without a queue returns to unplayed idle state at sentence 1 with no highlight.
    act(() => audio.end());
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    expect(row(0)).not.toHaveAttribute('data-active');
    expect(row(2)).not.toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '1/3');
    expect(screen.getAllByRole('button', { name: 'Play article' })).toHaveLength(2);
  });

  it('pauses on the active sentence button while keeping position, and resumes from sentence or article buttons', async () => {
    await openReader();

    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 2' }));
    await waitFor(() => expect(audio.paused).toBe(false));

    // Clicking the playing sentence pauses and keeps sentence 2 highlighted.
    await userEvent.click(screen.getByRole('button', { name: 'Pause article at sentence 2' }));
    expect(audio.paused).toBe(true);
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      sentence: 1,
      started: true,
    });
    expect(row(1)).toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '2/3');
    expect(screen.getAllByRole('button', { name: 'Resume article' })).toHaveLength(2);
    const resumeSentence = screen.getByRole('button', { name: 'Resume from sentence 2' });
    expect(resumeSentence.querySelector('[data-icon="play"]')).not.toBeNull();

    // Clicking that sentence button again resumes from sentence 2.
    await userEvent.click(resumeSentence);
    await waitFor(() => expect(audio.paused).toBe(false));
    expect(audio.currentTime).toBe(2.3);

    // Pausing again and clicking the bottom player's Resume article button resumes from sentence 2.
    await userEvent.click(screen.getByRole('button', { name: 'Pause article at sentence 2' }));
    expect(audio.paused).toBe(true);
    await userEvent.click(within(player()).getByRole('button', { name: 'Resume article' }));
    await waitFor(() => expect(audio.paused).toBe(false));
    expect(audio.currentTime).toBe(2.3);
  });

  it('seeks while unplayed or paused without auto-playing, and keeps playing when active', async () => {
    await openReader();

    const slider = within(player()).getByRole('slider', { name: 'Article progress' });
    await userEvent.fill(slider, '2');

    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      sentence: 2,
      started: true,
    });
    expect(audio.paused).toBe(true);
    expect(row(2)).toHaveAttribute('data-active');
    expect(screen.getAllByRole('button', { name: 'Resume article' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Resume from sentence 3' })).toBeVisible();

    await userEvent.click(topButton('Resume article'));
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(4.8);

    await userEvent.fill(slider, '1');
    await waitFor(() => expect(audio.currentTime).toBe(2.3));
    expect(usePlayerStore.getState().status).toBe('playing');
    expect(row(1)).toHaveAttribute('data-active');
  });

  it('steps sentences with boundaries when unqueued and advances when queued', async () => {
    await openReader();
    const step = (delta: -1 | 1) => {
      let moved = false;
      act(() => {
        moved = stepSentence(delta);
      });
      return moved;
    };

    // Unplayed at sentence 1: stepping back is a no-op and stays unplayed.
    expect(step(-1)).toBe(false);
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    expect(row(0)).not.toHaveAttribute('data-active');

    // Stepping forward highlights sentence 2 without auto-playing.
    expect(step(1)).toBe(true);
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      started: true,
      sentence: 1,
    });
    expect(row(1)).toHaveAttribute('data-active');

    expect(step(1)).toBe(true);
    expect(usePlayerStore.getState().sentence).toBe(2);
    // At the last sentence without a queue: stepping forward is a no-op.
    expect(step(1)).toBe(false);
    expect(usePlayerStore.getState().sentence).toBe(2);

    // With a queue, stepping past the last sentence advances to the next article.
    act(() => usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 }));
    expect(step(1)).toBe(true);
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
  });

  it('steps sentences with player buttons across unplayed, paused, playing and queued states', async () => {
    await openReader();

    // Unplayed at sentence 1: previous is disabled, next is enabled.
    expect(prevSentenceButton()).toBeDisabled();
    expect(nextSentenceButton()).toBeEnabled();

    // Clicking Next while unplayed highlights sentence 2 without auto-playing.
    await userEvent.click(nextSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      started: true,
      sentence: 1,
    });
    expect(audio.paused).toBe(true);
    expect(row(1)).toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '2/3');
    expect(prevSentenceButton()).toBeEnabled();
    expect(nextSentenceButton()).toBeEnabled();

    // Stepping to the last sentence without a queue disables Next.
    await userEvent.click(nextSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      started: true,
      sentence: 2,
    });
    expect(audio.paused).toBe(true);
    expect(row(2)).toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '3/3');
    expect(prevSentenceButton()).toBeEnabled();
    expect(nextSentenceButton()).toBeDisabled();

    // Clicking Previous while paused moves back without auto-playing and re-enables Next.
    await userEvent.click(prevSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      started: true,
      sentence: 1,
    });
    expect(audio.paused).toBe(true);
    expect(row(1)).toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '2/3');
    expect(nextSentenceButton()).toBeEnabled();

    // While playing, Next and Previous continue playing from the target sentence.
    await userEvent.click(topButton('Resume article'));
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    await userEvent.click(nextSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 2 });
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(4.8);
    expect(row(2)).toHaveAttribute('data-active');

    await userEvent.click(prevSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 1 });
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(2.3);

    await userEvent.click(prevSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 0 });
    expect(audio.currentTime).toBe(0);
    expect(prevSentenceButton()).toBeDisabled();

    // With a queue at the last sentence, Next stays enabled and advances to the next article.
    act(() => {
      usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 });
      audio.moveTo(5);
    });
    expect(usePlayerStore.getState().sentence).toBe(2);
    expect(nextSentenceButton()).toBeEnabled();
    await userEvent.click(nextSentenceButton());
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
  });

  it('finishes the queue with Playback finished when clicking Next sentence on the last sentence of the last queued article', async () => {
    usePlayerStore.setState({ queue: ['a'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    act(() => audio.moveTo(5));
    expect(usePlayerStore.getState().sentence).toBe(2);

    expect(nextSentenceButton()).toBeEnabled();
    await userEvent.click(nextSentenceButton());

    expect(router.push).toHaveBeenCalledWith('/');
    expect(await screen.findByText('Playback finished.')).toBeVisible();
    expect(usePlayerStore.getState().queue).toBeNull();
  });

  it('disables Next sentence at the last sentence and hides Next article once queueIndex moves past the current article', async () => {
    usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    act(() => audio.moveTo(5));
    expect(usePlayerStore.getState().sentence).toBe(2);
    expect(nextSentenceButton()).toBeEnabled();
    expect(within(player()).getByRole('button', { name: 'Next article' })).toBeVisible();

    act(() => usePlayerStore.setState({ queueIndex: 1 }));

    expect(nextSentenceButton()).toBeDisabled();
    expect(within(player()).queryByRole('button', { name: 'Next article' })).toBeNull();
  });

  it('does not step another article in the store when PlayerBar renders with current={false}', async () => {
    act(() => {
      open(readerArticle('other'));
      usePlayerStore.setState({ status: 'paused', started: true, sentence: 1 });
    });
    renderScreen(<PlayerBar title="New article" sentenceCount={3} sentence={1} current={false} />);

    await userEvent.click(nextSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({
      article: expect.objectContaining({ id: 'other' }),
      status: 'paused',
      started: true,
      sentence: 1,
    });

    await userEvent.click(prevSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({
      article: expect.objectContaining({ id: 'other' }),
      status: 'paused',
      started: true,
      sentence: 1,
    });
  });

  it('blurs sentence and article play buttons on pointer click while keeping keyboard focus', async () => {
    await openReader();

    const sentence2 = screen.getByRole('button', { name: 'Play from sentence 2' });
    await userEvent.click(sentence2);
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(document.activeElement).not.toBe(sentence2);

    const topPause = topButton('Pause article');
    await userEvent.click(topPause);
    expect(usePlayerStore.getState().status).toBe('paused');
    expect(document.activeElement).not.toBe(topPause);

    const bottomResume = within(player()).getByRole('button', { name: 'Resume article' });
    await userEvent.click(bottomResume);
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(document.activeElement).not.toBe(bottomResume);

    // Keyboard activation (detail === 0) keeps focus on the activated button.
    const sentence3 = screen.getByRole('button', { name: 'Play from sentence 3' });
    sentence3.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(usePlayerStore.getState().sentence).toBe(2));
    expect(document.activeElement).toBe(sentence3);
  });

  it('changes the speed from the speed panel and keeps it on the device', async () => {
    await openReader();
    await play();

    await userEvent.click(screen.getByRole('button', { name: 'Playback speed, 1×' }));
    const panel = screen.getByRole('dialog', { name: 'Playback speed' });
    expect(within(panel).getByRole('radio', { name: '1×' })).toBeChecked();
    await userEvent.click(within(panel).getByRole('radio', { name: '1.25×' }));

    expect(screen.queryByRole('dialog', { name: 'Playback speed' })).toBeNull();
    expect(audio.playbackRate).toBe(1.25);
    expect(screen.getByRole('button', { name: 'Playback speed, 1.25×' })).toBeVisible();
    expect(window.localStorage.getItem('vexto.playback-speed')).toBe('1.25');
  });

  it('offers Tap to continue when the browser refuses to start the audio', async () => {
    await openReader();
    audio.answer = 'blocked';

    await userEvent.click(topButton('Play article'));

    const tap = await within(player()).findByRole('button', { name: 'Tap to continue' });
    expect(within(player()).queryByRole('slider')).toBeNull();
    expect(within(player()).queryByRole('button', { name: 'Previous sentence' })).toBeNull();
    expect(within(player()).queryByRole('button', { name: 'Next sentence' })).toBeNull();
    expect(within(player()).getByRole('button', { name: 'Playback speed, 1×' })).toBeVisible();
    act(() => usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 }));
    expect(within(player()).getByRole('button', { name: 'Next article' })).toBeVisible();
    expect(within(player()).queryByRole('button', { name: 'Previous sentence' })).toBeNull();
    expect(within(player()).queryByRole('button', { name: 'Next sentence' })).toBeNull();
    act(() => usePlayerStore.setState({ queue: null, queueIndex: 0 }));
    audio.answer = 'play';
    await userEvent.click(tap);
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(within(player()).getByRole('button', { name: 'Pause article' })).toBeVisible();

    // Toggling while blocked also resumes playback from the current sentence.
    act(() => usePlayerStore.setState({ status: 'blocked', sentence: 1, started: true }));
    act(() => toggle());
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(2.3);
  });

  it('says the article could not play and stays unplayed at sentence 1, and plays it on Retry', async () => {
    let refuse = true;
    answer({
      playback: () => (refuse ? json(503, errorBody('UNAVAILABLE', true)) : playbackAddress('a')),
    });
    await openReader();

    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 2' }));

    const notice = await screen.findByRole('status');
    await waitFor(() => expect(notice).toHaveTextContent("Couldn't play this article.Retry"));
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    expect(row(0)).not.toHaveAttribute('data-active');
    expect(row(1)).not.toHaveAttribute('data-active');
    expectPlayerMeta('Lunar dust shields a', '1/3');
    expect(screen.getAllByRole('button', { name: 'Play article' })).toHaveLength(2);
    refuse = false;
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(2.3);
    expect(row(1)).toHaveAttribute('data-active');
  });

  it('stops at the current sentence when the audio fails while it plays, and plays on with Retry', async () => {
    await openReader();
    await play();
    act(() => audio.moveTo(2.5));

    act(() => {
      audio.dispatchEvent(new Event('error'));
    });

    const notice = await screen.findByText("Couldn't play this article.");
    const toast = notice.closest('[role="status"]') as HTMLElement;
    expect(usePlayerStore.getState().status).toBe('paused');
    expect(audio.paused).toBe(true);
    expect(row(1)).toHaveAttribute('data-active');
    await userEvent.click(within(toast).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(2.3);
  });

  it('ignores a stale playback address for an earlier article after switching and playing another', async () => {
    let resolveA: (response: Response) => void = () => undefined;
    const pendingA = new Promise<Response>((resolve) => {
      resolveA = resolve;
    });
    answer({
      playback: (articleId) => (articleId === 'a' ? pendingA : playbackAddress(articleId)),
    });
    await openReader('a');
    await userEvent.click(topButton('Play article'));
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('loading'));

    act(() => open(readerArticle('b')));
    await userEvent.click(topButton('Play article'));
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.src).toBe('https://audio.test/b.mp3');
    expect(audio.paused).toBe(false);

    await act(async () => {
      resolveA(playbackAddress('a'));
      await pendingA;
    });
    expect(audio.src).toBe('https://audio.test/b.mp3');
    expect(audio.paused).toBe(false);
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'playing',
      article: expect.objectContaining({ id: 'b' }),
    });
  });

  it('stays unplayed at sentence 1 when switching sentences during initial load and the request fails', async () => {
    let settlePlayback: (response: Response) => void = () => undefined;
    const pendingPlayback = new Promise<Response>((resolve) => {
      settlePlayback = resolve;
    });
    answer({ playback: () => pendingPlayback });
    await openReader();

    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 1' }));
    await waitFor(() =>
      expect(usePlayerStore.getState()).toMatchObject({ status: 'loading', sentence: 0 }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 3' }));
    await waitFor(() =>
      expect(usePlayerStore.getState()).toMatchObject({ status: 'loading', sentence: 2 }),
    );

    act(() => settlePlayback(json(503, errorBody('UNAVAILABLE', true))));

    const notice = await screen.findByRole('status');
    await waitFor(() => expect(notice).toHaveTextContent("Couldn't play this article.Retry"));
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    expect(row(0)).not.toHaveAttribute('data-active');
    expect(row(2)).not.toHaveAttribute('data-active');
    expect(screen.getAllByRole('button', { name: 'Play article' })).toHaveLength(2);
  });
});

describe('a continuous play', () => {
  it('shows the next article button, then goes through the list to the next article', async () => {
    usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(within(player()).getByRole('button', { name: 'Next article' })).toBeVisible();

    // Starting from a middle sentence keeps the queue and still advances when the article ends.
    await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 2' }));
    await waitFor(() => expect(usePlayerStore.getState().sentence).toBe(1));
    expect(usePlayerStore.getState().queue).toEqual(['a', 'b']);

    act(() => audio.end());

    expect(router.push).toHaveBeenCalledWith('/');
    expect(router.push).not.toHaveBeenCalledWith('/articles/b');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
    expect(usePlayerStore.getState()).toMatchObject({ queueIndex: 1, autoplay: 'b' });
  });

  it('skips to the next article with the next article button', async () => {
    usePlayerStore.setState({ queue: ['a', 'b', 'c'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');

    await userEvent.click(within(player()).getByRole('button', { name: 'Next article' }));

    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
  });

  it('says playback finished after the last article', async () => {
    usePlayerStore.setState({ queue: ['a'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));

    act(() => audio.end());

    expect(router.push).toHaveBeenCalledWith('/');
    expect(await screen.findByText('Playback finished.')).toBeVisible();
    expect(usePlayerStore.getState().queue).toBeNull();
  });

  it('skips an article that is gone and opens the one after it', async () => {
    answer({
      article: (id) =>
        id === 'b' ? json(404, errorBody('NOT_FOUND')) : json(200, { data: readerArticle(id) }),
    });
    usePlayerStore.setState({ queue: ['a', 'b', 'c'], queueIndex: 1, autoplay: 'b' });

    renderScreen(<ReaderScreen articleId="b" />);

    expect(await screen.findByText('This article is no longer available.')).toBeVisible();
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/c'), {
      timeout: 2_000,
    });
  });

  it('clears cached article data and advances continuous playback when reportArticleGone is triggered', async () => {
    const { queryClient, unmount } = renderScreen(<ReaderScreen articleId="b" />);
    await screen.findByRole('heading', { level: 1, name: 'Lunar dust shields b' });
    const listKey = articleListKey(DEFAULT_ARTICLE_QUERY);
    queryClient.setQueryData(listKey, {
      pages: [
        {
          data: [listItem(1, { id: 'a' }), listItem(2, { id: 'b' }), listItem(3, { id: 'c' })],
          meta: { nextCursor: null },
        },
      ],
      pageParams: [null],
    });
    expect(queryClient.getQueryData(['articles', 'detail', 'b'])).toBeDefined();
    act(() => usePlayerStore.setState({ queue: ['a', 'b', 'c'], queueIndex: 1 }));

    let handled = false;
    act(() => {
      handled = reportArticleGone('b');
    });

    expect(handled).toBe(true);
    expect(queryClient.getQueryData(['articles', 'detail', 'b'])).toBeUndefined();
    const listData = queryClient.getQueryData<{ pages: { data: { id: string }[] }[] }>(listKey);
    expect(listData?.pages[0].data.map((item) => item.id)).toEqual(['a', 'c']);
    expect(await screen.findByText('This article is no longer available.')).toBeVisible();
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/c'), {
      timeout: 2_000,
    });

    unmount();
    expect(reportArticleGone('c')).toBe(false);
  });
});

describe('the lock screen controls', () => {
  it('show the title and source, and play, pause and move to the next article', async () => {
    const handlers = new Map<string, (() => void) | null>();
    const session = {
      metadata: null as unknown,
      playbackState: 'none',
      setActionHandler: (action: string, handler: (() => void) | null) => {
        handlers.set(action, handler);
      },
    };
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
    vi.stubGlobal(
      'MediaMetadata',
      class {
        constructor(init: object) {
          Object.assign(this, init);
        }
      },
    );
    usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0, autoplay: 'a' });
    await openReader('a');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));

    expect({ ...(session.metadata as object) }).toEqual({
      title: 'Lunar dust shields a',
      artist: 'Inside Adams',
      album: 'vexto',
    });
    expect(session.playbackState).toBe('playing');
    act(() => handlers.get('pause')?.());
    expect(audio.paused).toBe(true);
    act(() => handlers.get('play')?.());
    await waitFor(() => expect(audio.paused).toBe(false));
    act(() => handlers.get('nexttrack')?.());
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });

    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaSession');
  });

  it('offer no next article without a queue', async () => {
    const handlers = new Map<string, (() => void) | null>();
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setActionHandler: (action: string, handler: (() => void) | null) => {
          handlers.set(action, handler);
        },
      },
    });
    await openReader('a');
    await play();

    expect(handlers.get('nexttrack')).toBeNull();
    expect(handlers.get('pause')).toEqual(expect.any(Function));

    Reflect.deleteProperty(navigator, 'mediaSession');
  });
});

describe('failures', () => {
  it('goes back to the list with a notice when the article is gone', async () => {
    answer({ article: () => json(404, errorBody('NOT_FOUND')) });

    renderScreen(<ReaderScreen articleId="gone" />);

    expect(await screen.findByText('This article is no longer available.')).toBeVisible();
    expect(router.push).toHaveBeenCalledWith('/');
  });

  it('shows a failed load in place of the text, with Retry and without a player', async () => {
    let failing = true;
    answer({
      article: (id) =>
        failing ? json(500, errorBody('INTERNAL', true)) : json(200, { data: readerArticle(id) }),
    });
    renderScreen(<ReaderScreen articleId="a" />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load this article.Retry");
    expect(screen.getByRole('button', { name: 'Articles' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Article player' })).toBeNull();

    failing = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Article player' })).toBeVisible();
  });

  it('says nothing when recording the visit fails, and the article still plays', async () => {
    answer({ visit: () => json(500, errorBody('INTERNAL', true)) });
    await openReader();

    await waitFor(() => expect(requests).toContainEqual(visitRequest));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/^Couldn't/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    await play();
    expect(row(0)).toHaveAttribute('data-active');
    expect(screen.queryByText(/^Couldn't/)).toBeNull();
  });
});

describe('looking words up', () => {
  it('sends a tapped word with its sentence and its place in it to the lookup bridge', async () => {
    const bridge = { lookUp: vi.fn(), openSelectionTool: vi.fn() };
    const remove = provideLookup(bridge);
    await openReader();

    await userEvent.click(screen.getByText('shields.'));

    expect(bridge.lookUp).toHaveBeenCalledWith({
      context: { kind: 'article', articleId: 'a', firstSentence: 2, lastSentence: 2 },
      contextText: 'Engineers want shields.',
      selection: { start: 15, end: 22 },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Select words for lookup' }));
    expect(bridge.openSelectionTool).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ kind: 'article', articleId: 'a' }),
      }),
    );
    remove();
  });

  it('offers no lookup without a bridge', async () => {
    await openReader();

    expect(screen.getByRole('button', { name: 'Select words for lookup' })).toBeDisabled();
  });

  it('handles cross-sentence drag selections, range adjustments, and ignores sentence play clicks while selection lingers', async () => {
    const bridge = { lookUp: vi.fn(), openSelectionTool: vi.fn() };
    const remove = provideLookup(bridge);
    try {
      await openReader();
      const articleText = document.querySelector('[data-lookup-text]') as HTMLElement;

      dragSelectWords(articleText, 'sticky.', 'clings');
      await waitFor(() => expect(bridge.lookUp).toHaveBeenCalledTimes(1));
      expect(bridge.lookUp).toHaveBeenNthCalledWith(1, {
        context: { kind: 'article', articleId: 'a', firstSentence: 0, lastSentence: 1 },
        contextText: 'Moon dust is sticky. It clings to suits.',
        selection: { start: 13, end: 30 },
      });

      // Clicking a sentence play button while the selection lingers plays without re-triggering lookup.
      await userEvent.click(screen.getByRole('button', { name: 'Play from sentence 2' }));
      await waitFor(() => expect(audio.paused).toBe(false));
      await waitSelectionTurn();
      expect(bridge.lookUp).toHaveBeenCalledTimes(1);

      // Adjusting the selection range and releasing triggers a new lookup with the updated bounds.
      dragSelectWords(articleText, 'sticky.', 'to');
      await waitFor(() => expect(bridge.lookUp).toHaveBeenCalledTimes(2));
      expect(bridge.lookUp).toHaveBeenNthCalledWith(2, {
        context: { kind: 'article', articleId: 'a', firstSentence: 0, lastSentence: 1 },
        contextText: 'Moon dust is sticky. It clings to suits.',
        selection: { start: 13, end: 33 },
      });
    } finally {
      remove();
    }
  });
});

function fiveSentenceArticle(id = 'a') {
  return readerArticle(id, {
    durationMs: 12_000,
    sentences: [
      { index: 0, paragraphIndex: 0, text: 'First sentence.', startMs: 0, endMs: 2_000 },
      { index: 1, paragraphIndex: 0, text: 'Second sentence.', startMs: 2_000, endMs: 4_000 },
      { index: 2, paragraphIndex: 0, text: 'Third sentence.', startMs: 4_000, endMs: 6_000 },
      { index: 3, paragraphIndex: 1, text: 'Fourth sentence.', startMs: 6_000, endMs: 8_000 },
      { index: 4, paragraphIndex: 1, text: 'Fifth sentence.', startMs: 8_000, endMs: 11_000 },
    ],
  });
}

describe('keyboard shortcuts', () => {
  it('toggles play, pause, resume and Tap to continue with Space when focus is on the page', async () => {
    await openReader();

    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(row(0)).toHaveAttribute('data-active');

    act(() => audio.moveTo(2.5));
    expect(usePlayerStore.getState().sentence).toBe(1);

    // Holding Space repeats keydown: prevent scroll without toggling again.
    const repeated = new KeyboardEvent('keydown', {
      key: ' ',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(repeated);
    });
    expect(repeated.defaultPrevented).toBe(true);
    expect(usePlayerStore.getState().status).toBe('playing');

    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 1 });
    expect(audio.paused).toBe(true);

    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(2.3);

    // Pressing Space while blocked resumes from the current sentence.
    act(() => usePlayerStore.setState({ status: 'blocked', sentence: 1, started: true }));
    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(audio.currentTime).toBe(2.3);
  });

  it('pauses at the current sentence on Space after mouse-clicking an earlier sentence button', async () => {
    answer({ article: (id) => json(200, { data: fiveSentenceArticle(id) }) });
    await openReader();

    const sentence2 = screen.getByRole('button', { name: 'Play from sentence 2' });
    await userEvent.click(sentence2);
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(document.activeElement).not.toBe(sentence2);

    act(() => audio.moveTo(6.5));
    expect(usePlayerStore.getState().sentence).toBe(3);

    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      sentence: 3,
      started: true,
    });
    expect(audio.paused).toBe(true);
    expect(row(3)).toHaveAttribute('data-active');
  });

  it('keeps Enter on a sentence button for that sentence while Space toggles whole-article playback', async () => {
    answer({ article: (id) => json(200, { data: fiveSentenceArticle(id) }) });
    await openReader();

    const sentence3 = screen.getByRole('button', { name: 'Play from sentence 3' });
    sentence3.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(usePlayerStore.getState().sentence).toBe(2);
    expect(document.activeElement).toBe(sentence3);

    // Playback advances to sentence 5 while keyboard focus remains on sentence 3.
    act(() => audio.moveTo(9));
    expect(usePlayerStore.getState().sentence).toBe(4);
    expect(document.activeElement).toBe(sentence3);

    // Space pauses whole-article playback at sentence 5 instead of restarting sentence 3.
    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      sentence: 4,
      started: true,
    });
    expect(audio.paused).toBe(true);
    expect(document.activeElement).toBe(sentence3);

    // Pressing Space again resumes from sentence 5.
    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(usePlayerStore.getState().sentence).toBe(4);
    expect(audio.currentTime).toBe(8);

    // Enter still activates sentence 3 directly.
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(usePlayerStore.getState().sentence).toBe(2));
    expect(audio.currentTime).toBe(4);
  });

  it('lets Space activate non-sentence buttons natively and toggles playback from the progress slider', async () => {
    await openReader();

    const speedButton = screen.getByRole('button', { name: 'Playback speed, 1×' });
    speedButton.focus();
    await userEvent.keyboard(' ');
    expect(screen.getByRole('dialog', { name: 'Playback speed' })).toBeVisible();
    expect(usePlayerStore.getState().status).toBe('idle');
    await userEvent.keyboard('{Escape}');

    const backButton = screen.getByRole('button', { name: 'Articles' });
    backButton.focus();
    await userEvent.keyboard(' ');
    expect(router.replace).toHaveBeenCalledWith('/');
    expect(usePlayerStore.getState().status).toBe('idle');

    const slider = within(player()).getByRole('slider', { name: 'Article progress' });
    slider.focus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));

    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState().status).toBe('paused');
  });

  it('blurs Previous/Next sentence buttons on mouse click so Space toggles playback, while keyboard focus activates them natively', async () => {
    await openReader();

    // Mouse-clicking Next sentence blurs it, so pressing Space afterwards starts playback.
    await userEvent.click(nextSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 1 });
    expect(document.activeElement).not.toBe(nextSentenceButton());

    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    expect(usePlayerStore.getState().sentence).toBe(1);

    // Mouse-clicking Previous sentence also blurs it, so pressing Space afterwards pauses playback.
    await userEvent.click(prevSentenceButton());
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 0 });
    expect(document.activeElement).not.toBe(prevSentenceButton());

    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 0 });

    // Keyboard focus on Next sentence activates stepping with Space/Enter rather than toggling play.
    const next = nextSentenceButton();
    next.focus();
    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 1 });
    expect(document.activeElement).toBe(next);

    await userEvent.keyboard('{Enter}');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 2 });
    expect(next).toBeDisabled();

    // Keyboard focus on Previous sentence activates stepping with Space and Enter without playing.
    const prev = prevSentenceButton();
    prev.focus();
    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 1 });
    expect(document.activeElement).toBe(prev);

    await userEvent.keyboard('{Enter}');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'paused', sentence: 0 });
    expect(prev).toBeDisabled();
  });

  it('steps sentences with ArrowUp and ArrowDown, including on the slider while keeping ArrowLeft and ArrowRight native', async () => {
    await openReader();

    // At sentence 1 while unplayed, ArrowUp is a no-op.
    await userEvent.keyboard('{ArrowUp}');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    expect(row(0)).not.toHaveAttribute('data-active');

    // ArrowDown highlights sentence 2 without auto-playing.
    await userEvent.keyboard('{ArrowDown}');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'paused',
      started: true,
      sentence: 1,
    });
    expect(audio.paused).toBe(true);
    expect(row(1)).toHaveAttribute('data-active');

    // While playing, ArrowDown and ArrowUp continue playback from the target sentence.
    await userEvent.keyboard(' ');
    await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
    await userEvent.keyboard('{ArrowDown}');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 2 });
    expect(audio.currentTime).toBe(4.8);

    // At the last sentence without a queue, ArrowDown is a no-op.
    await userEvent.keyboard('{ArrowDown}');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 2 });

    await userEvent.keyboard('{ArrowUp}');
    expect(usePlayerStore.getState()).toMatchObject({ status: 'playing', sentence: 1 });
    expect(audio.currentTime).toBe(2.3);

    // On the progress slider, ArrowDown/ArrowUp step visually and ArrowRight/ArrowLeft adjust natively.
    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState().status).toBe('paused');
    const slider = within(player()).getByRole('slider', { name: 'Article progress' });
    slider.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(usePlayerStore.getState().sentence).toBe(2);
    await userEvent.keyboard('{ArrowUp}');
    expect(usePlayerStore.getState().sentence).toBe(1);
    await userEvent.keyboard('{ArrowRight}');
    expect(usePlayerStore.getState().sentence).toBe(2);
    await userEvent.keyboard('{ArrowLeft}');
    expect(usePlayerStore.getState().sentence).toBe(1);

    // With a queue, ArrowDown past the last sentence advances to the next article.
    act(() => usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 }));
    await userEvent.keyboard('{ArrowDown}');
    expect(usePlayerStore.getState().sentence).toBe(2);
    await userEvent.keyboard('{ArrowDown}');
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
  });

  it('does not advance on repeated ArrowDown or double-advance on rapid ArrowDown at the last sentence', async () => {
    await openReader('a');
    act(() => usePlayerStore.setState({ queue: ['a', 'b', 'c'], queueIndex: 0, sentence: 2 }));

    const repeated = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(repeated);
    });
    expect(repeated.defaultPrevented).toBe(true);
    expect(usePlayerStore.getState().queueIndex).toBe(0);
    expect(router.push).not.toHaveBeenCalled();

    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    expect(usePlayerStore.getState().queueIndex).toBe(1);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });
    expect(router.push).not.toHaveBeenCalledWith('/articles/c');
    expect(usePlayerStore.getState().queueIndex).toBe(1);
  });

  it('suppresses shortcuts when an overlay is open, a modifier is held, or a text input has focus', async () => {
    await openReader();

    const assertSuppressed = async () => {
      await userEvent.keyboard(' ');
      await userEvent.keyboard('{ArrowDown}');
      await userEvent.keyboard('{ArrowUp}');
      expect(usePlayerStore.getState()).toMatchObject({
        status: 'idle',
        started: false,
        sentence: 0,
      });
    };

    // Speed popover open: focus enters the popover and reader shortcuts stay suppressed.
    await userEvent.click(screen.getByRole('button', { name: 'Playback speed, 1×' }));
    const speedDialog = screen.getByRole('dialog', { name: 'Playback speed' });
    expect(speedDialog).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(speedDialog).getByRole('radio', { name: '1×' })),
    );
    await userEvent.keyboard(' ');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    // Move focus off the radio group so ArrowDown/ArrowUp do not select a speed and close it.
    within(speedDialog).getByRole('button', { name: 'Close speed' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowUp}');
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });
    await userEvent.keyboard('{Escape}');

    // Select words popover, Account menu, lookup layer and grammar card overlays.
    const overlays = [
      () => {
        const panel = document.createElement('section');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Select words');
        return panel;
      },
      () => {
        const menu = document.createElement('section');
        menu.setAttribute('role', 'dialog');
        menu.setAttribute('aria-label', 'Account');
        return menu;
      },
      () => {
        const layer = document.createElement('div');
        layer.setAttribute('data-lookup-layer', '0');
        return layer;
      },
      () => {
        const card = document.createElement('div');
        card.setAttribute('data-grammar-layer', '');
        return card;
      },
    ];
    for (const makeOverlay of overlays) {
      const node = makeOverlay();
      document.body.append(node);
      try {
        await assertSuppressed();
      } finally {
        node.remove();
      }
    }

    // Modifier keys suppress Space, ArrowDown and ArrowUp.
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      for (const key of [' ', 'ArrowDown', 'ArrowUp']) {
        const event = new KeyboardEvent('keydown', {
          key,
          ...init,
          bubbles: true,
          cancelable: true,
        });
        act(() => {
          document.body.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(usePlayerStore.getState()).toMatchObject({
      status: 'idle',
      started: false,
      sentence: 0,
    });

    // Focused text input suppresses Space, ArrowDown and ArrowUp.
    const input = document.createElement('input');
    input.type = 'text';
    document.body.append(input);
    try {
      input.focus();
      await assertSuppressed();
    } finally {
      input.remove();
    }
  });

  it('opens grammar analysis with a using focused > highlighted > first sentence priority and keyboard focus return', async () => {
    const grammar = { openGrammar: vi.fn() };
    const remove = provideGrammar(grammar);
    try {
      await openReader();

      // Unplayed and no sentence focused: targets sentence 1.
      await userEvent.keyboard('a');
      expect(grammar.openGrammar).toHaveBeenLastCalledWith({
        articleId: 'a',
        sentenceIndex: 0,
        sentenceText: 'Moon dust is sticky.',
        trigger: screen.getByRole('button', { name: 'Analyze sentence 1' }),
        keyboardOpened: true,
      });

      // Highlighted at sentence 2, focus outside sentences: targets sentence 2.
      await userEvent.keyboard('{ArrowDown}');
      expect(row(1)).toHaveAttribute('data-active');
      await userEvent.keyboard('a');
      expect(grammar.openGrammar).toHaveBeenLastCalledWith({
        articleId: 'a',
        sentenceIndex: 1,
        sentenceText: 'It clings to suits.',
        trigger: screen.getByRole('button', { name: 'Analyze sentence 2' }),
        keyboardOpened: true,
      });

      // Focused on sentence 3's play button while sentence 2 is highlighted: targets sentence 3.
      const play3 = screen.getByRole('button', { name: 'Play from sentence 3' });
      play3.focus();
      await userEvent.keyboard('a');
      expect(grammar.openGrammar).toHaveBeenLastCalledWith({
        articleId: 'a',
        sentenceIndex: 2,
        sentenceText: 'Engineers want shields.',
        trigger: screen.getByRole('button', { name: 'Analyze sentence 3' }),
        keyboardOpened: true,
      });

      // Focused on sentence 1's grammar button while sentence 2 is highlighted: targets sentence 1.
      const analyze1 = screen.getByRole('button', { name: 'Analyze sentence 1' });
      analyze1.focus();
      await userEvent.keyboard('a');
      expect(grammar.openGrammar).toHaveBeenLastCalledWith({
        articleId: 'a',
        sentenceIndex: 0,
        sentenceText: 'Moon dust is sticky.',
        trigger: analyze1,
        keyboardOpened: true,
      });
    } finally {
      remove();
    }
  });

  it('opens Select words with w pre-selecting focused > highlighted > first sentence', async () => {
    const bridge = { lookUp: vi.fn(), openSelectionTool: vi.fn() };
    const remove = provideLookup(bridge);
    try {
      await openReader();
      const selectButton = screen.getByRole('button', { name: 'Select words for lookup' });

      // Unplayed and unfocused: pre-selects sentence 1 (index 0).
      await userEvent.keyboard('w');
      expect(bridge.openSelectionTool).toHaveBeenLastCalledWith({
        anchor: selectButton,
        initialChoice: 0,
        context: {
          kind: 'article',
          articleId: 'a',
          sentences: expect.arrayContaining([expect.objectContaining({ index: 0 })]),
        },
      });

      // Highlighted at sentence 2: pre-selects sentence 2 (index 1).
      await userEvent.keyboard('{ArrowDown}');
      await userEvent.keyboard('w');
      expect(bridge.openSelectionTool).toHaveBeenLastCalledWith(
        expect.objectContaining({ anchor: selectButton, initialChoice: 1 }),
      );

      // Focused on sentence 3 while sentence 2 is highlighted: pre-selects sentence 3 (index 2).
      screen.getByRole('button', { name: 'Play from sentence 3' }).focus();
      await userEvent.keyboard('w');
      expect(bridge.openSelectionTool).toHaveBeenLastCalledWith(
        expect.objectContaining({ anchor: selectButton, initialChoice: 2 }),
      );
    } finally {
      remove();
    }
  });

  it('steps playback speed with [ and ] clamped to bounds and opens the speed popover with s', async () => {
    await openReader();
    await play();

    await userEvent.keyboard('[[');
    expect(usePlayerStore.getState().speed).toBe(0.75);
    expect(audio.playbackRate).toBe(0.75);
    expect(screen.getByRole('button', { name: 'Playback speed, 0.75×' })).toBeVisible();

    // Clamped at minimum speed.
    await userEvent.keyboard('[[');
    expect(usePlayerStore.getState().speed).toBe(0.75);
    expect(audio.playbackRate).toBe(0.75);

    for (const expected of [1, 1.25, 1.5, 2]) {
      await userEvent.keyboard(']');
      expect(usePlayerStore.getState().speed).toBe(expected);
      expect(audio.playbackRate).toBe(expected);
    }
    // Clamped at maximum speed.
    await userEvent.keyboard(']');
    expect(usePlayerStore.getState().speed).toBe(2);
    expect(audio.playbackRate).toBe(2);
    expect(window.localStorage.getItem('vexto.playback-speed')).toBe('2');

    // Pressing s opens the Speed popover with the current speed focused and Escape returns focus.
    await userEvent.keyboard('s');
    const panel = screen.getByRole('dialog', { name: 'Playback speed' });
    expect(panel).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(panel).getByRole('radio', { name: '2×' })),
    );
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Playback speed' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Playback speed, 2×' }));
  });

  it('advances to the next queued article with n and returns to Articles with b', async () => {
    await openReader('a');

    // Without a queue, n does nothing.
    await userEvent.keyboard('n');
    expect(router.push).not.toHaveBeenCalled();

    // With a queue, n advances to the next article.
    act(() => usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 }));
    await userEvent.keyboard('n');
    expect(router.push).toHaveBeenCalledWith('/');
    await waitFor(() => expect(router.push).toHaveBeenLastCalledWith('/articles/b'), {
      timeout: 2_000,
    });

    // Pressing b returns to Articles and schedules list restoration.
    useArticleListStore.setState({ restoring: false });
    router.replace.mockReset();
    router.back.mockReset();
    await userEvent.keyboard('b');
    expect(useArticleListStore.getState().restoring).toBe(true);
    expect(router.replace.mock.calls.length + router.back.mock.calls.length).toBe(1);
  });

  it('suppresses a, w, [, ], s, n and b when an overlay is open, a modifier is held, or a text input is focused', async () => {
    const grammar = { openGrammar: vi.fn() };
    const lookup = { lookUp: vi.fn(), openSelectionTool: vi.fn() };
    const removeGrammar = provideGrammar(grammar);
    const removeLookup = provideLookup(lookup);
    try {
      await openReader('a');
      act(() => usePlayerStore.setState({ queue: ['a', 'b'], queueIndex: 0 }));

      const assertNoneTriggered = () => {
        expect(grammar.openGrammar).not.toHaveBeenCalled();
        expect(lookup.openSelectionTool).not.toHaveBeenCalled();
        expect(usePlayerStore.getState().speed).toBe(1);
        expect(screen.queryByRole('dialog', { name: 'Playback speed' })).toBeNull();
        expect(router.push).not.toHaveBeenCalled();
        expect(router.replace).not.toHaveBeenCalled();
        expect(router.back).not.toHaveBeenCalled();
      };

      // Lookup overlay suppresses all reader keys.
      const overlay = document.createElement('div');
      overlay.setAttribute('data-lookup-layer', '');
      document.body.append(overlay);
      try {
        for (const key of ['a', 'w', '[[', ']', 's', 'n', 'b']) {
          await userEvent.keyboard(key);
        }
        assertNoneTriggered();
      } finally {
        overlay.remove();
      }

      // Modifier keys suppress reader keys.
      for (const key of ['a', 'w', '[', ']', 's', 'n', 'b']) {
        act(() => {
          document.body.dispatchEvent(
            new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }),
          );
          document.body.dispatchEvent(
            new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true }),
          );
        });
      }
      assertNoneTriggered();

      // Focused text input suppresses reader keys.
      const input = document.createElement('input');
      input.type = 'text';
      document.body.append(input);
      try {
        input.focus();
        for (const key of ['a', 'w', '[[', ']', 's', 'n', 'b']) {
          await userEvent.keyboard(key);
        }
        assertNoneTriggered();
      } finally {
        input.remove();
      }
    } finally {
      removeGrammar();
      removeLookup();
    }
  });
});

describe('sentence grammar entry', () => {
  it('matches play button colors in inactive and active states and opens grammar without pausing playback', async () => {
    const grammar = { openGrammar: vi.fn() };
    const remove = provideGrammar(grammar);
    try {
      await openReader();

      const play2 = screen.getByRole('button', { name: 'Play from sentence 2' });
      const analyze2 = screen.getByRole('button', { name: 'Analyze sentence 2' });
      expect(analyze2.querySelector('[data-icon="list-tree"]')).not.toBeNull();
      expect(play2.className).toContain('text-muted');
      expect(analyze2.className).toContain('text-muted');

      await play();
      act(() => audio.moveTo(2.4));
      expect(row(1)).toHaveAttribute('data-active');
      const activePlay2 = screen.getByRole('button', { name: 'Pause article at sentence 2' });
      expect(activePlay2.className).toContain('text-accent');
      expect(analyze2.className).toContain('text-accent');

      await userEvent.click(analyze2);
      expect(document.activeElement).not.toBe(analyze2);
      expect(usePlayerStore.getState().status).toBe('playing');
      expect(audio.paused).toBe(false);
      expect(grammar.openGrammar).toHaveBeenCalledWith({
        articleId: 'a',
        sentenceIndex: 1,
        sentenceText: 'It clings to suits.',
        trigger: analyze2,
        keyboardOpened: false,
      });
    } finally {
      remove();
    }
  });

  it('activates a focused sentence grammar button natively on Space without toggling playback', async () => {
    const grammar = { openGrammar: vi.fn() };
    const remove = provideGrammar(grammar);
    try {
      await openReader();

      const analyze1 = screen.getByRole('button', { name: 'Analyze sentence 1' });
      analyze1.focus();
      await userEvent.keyboard(' ');

      expect(usePlayerStore.getState().status).toBe('idle');
      expect(grammar.openGrammar).toHaveBeenCalledWith({
        articleId: 'a',
        sentenceIndex: 0,
        sentenceText: 'Moon dust is sticky.',
        trigger: analyze1,
        keyboardOpened: true,
      });
    } finally {
      remove();
    }
  });
});

describe('article player audioSession routing', () => {
  it('sets navigator.audioSession.type to playback when preparing and starting article audio', async () => {
    const fakeSession = installFakeAudioSession('play-and-record');

    let resolvePlayback!: (response: Response) => void;
    try {
      answer({
        playback: () =>
          new Promise<Response>((resolve) => {
            resolvePlayback = resolve;
          }),
      });
      await openReader();

      await userEvent.click(topButton('Play article'));
      await waitFor(() => expect(usePlayerStore.getState().status).toBe('loading'));
      expect(fakeSession.session.type).toBe('playback');

      // Re-asserts playback right before audio.play() even if changed while fetching the URL.
      fakeSession.session.type = 'auto';
      resolvePlayback(playbackAddress('a'));
      await waitFor(() => expect(usePlayerStore.getState().status).toBe('playing'));
      expect(fakeSession.session.type).toBe('playback');
    } finally {
      fakeSession.restore();
    }
  });
});
