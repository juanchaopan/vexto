// The frame of the application's screens (.docs/design/screens.md, 顶栏, 焦点与键鼠操作): the
// Vocabulary button carries the due and new reviews of Speak, Spell and Translate added together,
// shows no dots for 0, keeps the counts it had when they cannot be read again, and hosts global
// keyboard shortcuts (? help modal and g→a / g→v / g→m navigation chords).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { refreshReviewCounts } from '../../../lib/ui/review-counts.ts';
import { AppShell } from './app-shell.tsx';

// next/link reads process.env, which a browser does not have.
vi.hoisted(() => {
  (globalThis as { process?: unknown }).process ??= { env: {} };
});

vi.mock('next/navigation', () => ({
  usePathname: () => '/review/spell',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
}));
vi.mock('@clerk/nextjs', () => ({
  useClerk: () => ({ signOut: vi.fn() }),
  useUser: () => ({ user: { fullName: 'Alex Chen' } }),
}));

const fetchMock = vi.spyOn(window, 'fetch');

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

const countsBody = (
  speak: [number, number],
  spell: [number, number],
  translate: [number, number],
) =>
  new Response(
    JSON.stringify({
      data: {
        speak: { due: speak[0], new: speak[1] },
        spell: { due: spell[0], new: spell[1] },
        translate: { due: translate[0], new: translate[1] },
      },
    }),
    { status: 200 },
  );

function renderShell(children: ReactNode = <p>Screen</p>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AppShell>{children}</AppShell>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe('the frame', () => {
  it('adds the counts of Speak, Spell and Translate on the Vocabulary button', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([2, 3], [3, 2], [2, 2]));

    renderShell();

    const vocabulary = await screen.findByRole('link', {
      name: 'Vocabulary, 7 due reviews, 7 new reviews',
    });
    expect(vocabulary).toHaveAttribute('aria-current', 'page');
    expect(screen.getAllByText('7')).toHaveLength(2);
    expect(screen.getByText('Screen')).toBeVisible();
  });

  it('draws no dot for a count of 0 and keeps the counts when reading them again fails', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([0, 0], [0, 1], [0, 0]));
    const queryClient = renderShell();
    await screen.findByRole('link', { name: 'Vocabulary, 0 due reviews, 1 new reviews' });
    expect(screen.queryByText('0')).toBeNull();

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    act(() => refreshReviewCounts(queryClient));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      screen.getByRole('link', { name: 'Vocabulary, 0 due reviews, 1 new reviews' }),
    ).toBeVisible();
  });

  it('toggles the Keyboard shortcuts dialog on ? and restores focus on close', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([0, 0], [0, 0], [0, 0]));
    renderShell(<button type="button">Action</button>);

    const action = screen.getByRole('button', { name: 'Action' });
    action.focus();
    expect(document.activeElement).toBe(action);

    await userEvent.keyboard('?');
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(dialog).toBeVisible();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Close keyboard shortcuts' }),
    );

    await userEvent.keyboard('?');
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    expect(document.activeElement).toBe(action);
  });

  it('ignores ? in inputs/selects, with modifiers, or when another modal/popover is open, while allowing it over a lookup layer', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([0, 0], [0, 0], [0, 0]));
    renderShell(
      <div>
        <input aria-label="Search" type="search" />
        <select aria-label="Filter">
          <option value="a">A</option>
        </select>
        <button type="button">Focus me</button>
      </div>,
    );

    const search = screen.getByRole('searchbox', { name: 'Search' });
    search.focus();
    await userEvent.keyboard('?');
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();

    const select = screen.getByRole('combobox', { name: 'Filter' });
    select.focus();
    await userEvent.keyboard('?');
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();

    const button = screen.getByRole('button', { name: 'Focus me' });
    button.focus();
    for (const init of [
      { key: '?', ctrlKey: true },
      { key: '?', metaKey: true },
      { key: '?', altKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      button.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();

    // Open Account menu popover: `?` must not open shortcuts over a popover.
    await userEvent.click(screen.getByRole('button', { name: 'Account menu' }));
    expect(screen.getByRole('dialog', { name: 'Account' })).toBeVisible();
    await userEvent.keyboard('?');
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Account' })).toBeNull();

    // A non-modal lookup layer still permits `?`.
    const lookupLayer = document.createElement('section');
    lookupLayer.setAttribute('data-lookup-layer', 'true');
    document.body.append(lookupLayer);
    try {
      button.focus();
      await userEvent.keyboard('?');
      expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    } finally {
      lookupLayer.remove();
    }
  });

  it('triggers Articles, Vocabulary and Account menu via g→a, g→v and g→m chords', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([0, 0], [0, 0], [0, 0]));
    renderShell(<button type="button">Focus me</button>);

    const articlesLink = screen.getByRole('link', { name: 'Articles' });
    const vocabularyLink = screen.getByRole('link', { name: /^Vocabulary/ });
    const clickedPaths: string[] = [];
    const interceptClick = (event: MouseEvent) => {
      event.preventDefault();
      clickedPaths.push(new URL((event.currentTarget as HTMLAnchorElement).href).pathname);
    };
    articlesLink.addEventListener('click', interceptClick);
    vocabularyLink.addEventListener('click', interceptClick);

    try {
      screen.getByRole('button', { name: 'Focus me' }).focus();

      await userEvent.keyboard('ga');
      expect(clickedPaths).toEqual(['/']);

      await userEvent.keyboard('gv');
      expect(clickedPaths).toEqual(['/', '/vocabulary']);

      await userEvent.keyboard('gm');
      expect(screen.getByRole('dialog', { name: 'Account' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Account menu' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Account' })).toBeNull();
    } finally {
      articlesLink.removeEventListener('click', interceptClick);
      vocabularyLink.removeEventListener('click', interceptClick);
    }
  });

  it('expires the g chord after 800ms and suppresses it in text inputs and when overlays are open', async () => {
    fetchMock.mockResolvedValueOnce(countsBody([0, 0], [0, 0], [0, 0]));
    renderShell(
      <div>
        <input aria-label="Search" type="search" />
        <button type="button">Focus me</button>
      </div>,
    );

    const articlesLink = screen.getByRole('link', { name: 'Articles' });
    const clicked = vi.fn((event: MouseEvent) => event.preventDefault());
    articlesLink.addEventListener('click', clicked);

    try {
      // Ignored inside text inputs.
      const search = screen.getByRole('searchbox', { name: 'Search' });
      search.focus();
      await userEvent.keyboard('ga');
      expect(clicked).not.toHaveBeenCalled();

      // Suppressed when an overlay (such as a lookup layer) is open.
      const lookupLayer = document.createElement('section');
      lookupLayer.setAttribute('data-lookup-layer', 'true');
      document.body.append(lookupLayer);
      try {
        screen.getByRole('button', { name: 'Focus me' }).focus();
        await userEvent.keyboard('ga');
        expect(clicked).not.toHaveBeenCalled();
      } finally {
        lookupLayer.remove();
      }

      // Expires after the 800ms window.
      screen.getByRole('button', { name: 'Focus me' }).focus();
      await userEvent.keyboard('g');
      await new Promise((resolve) => setTimeout(resolve, 850));
      await userEvent.keyboard('a');
      expect(clicked).not.toHaveBeenCalled();

      // Non-matching follow-up key clears the chord without preventing default.
      await userEvent.keyboard('g');
      const otherEvent = new KeyboardEvent('keydown', {
        key: 'x',
        bubbles: true,
        cancelable: true,
      });
      document.activeElement?.dispatchEvent(otherEvent);
      expect(otherEvent.defaultPrevented).toBe(false);
      await userEvent.keyboard('a');
      expect(clicked).not.toHaveBeenCalled();
    } finally {
      articlesLink.removeEventListener('click', clicked);
    }
  });
});
