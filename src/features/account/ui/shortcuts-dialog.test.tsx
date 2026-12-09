// The keyboard shortcuts reference modal (.docs/design/screens.md, 浮层和对话框, 93): opens as
// a native modal dialog, focuses the close button, traps Tab, renders all 6 shortcut groups
// including literal `/` keycaps, closes on Escape/?/X/backdrop, and restores focus.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ShortcutsDialog } from './shortcuts-dialog.tsx';

afterEach(() => {
  cleanup();
});

function DialogHarness({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Trigger
      </button>
      <ShortcutsDialog open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

describe('ShortcutsDialog', () => {
  it('opens as a modal with all 6 groups, focuses the close button, traps Tab, and restores focus', async () => {
    render(<DialogHarness />);
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();

    const trigger = screen.getByRole('button', { name: 'Trigger' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog).toHaveAttribute('open');
    expect(dialog.matches(':modal')).toBe(true);

    const closeButton = screen.getByRole('button', { name: 'Close keyboard shortcuts' });
    expect(document.activeElement).toBe(closeButton);

    for (const heading of [
      'Global',
      'Articles',
      'Reader',
      'Lookup, Grammar & Word detail',
      'Vocabulary',
      'Review',
    ]) {
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    }

    // Literal `/` in both Articles and Vocabulary "Focus search" rows renders as a <kbd> badge.
    const slashBadges = [...dialog.querySelectorAll('kbd')].filter((el) => el.textContent === '/');
    expect(slashBadges).toHaveLength(2);

    // Review group shows Play example with `e` only (no recording playback shortcut).
    const reviewSection = screen.getByRole('region', { name: 'Review' });
    const playExampleLabel = within(reviewSection).getByText('Play example');
    expect(playExampleLabel).toBeVisible();
    expect(within(reviewSection).queryByText('Play example / recording')).toBeNull();
    const playExampleRow = playExampleLabel.closest('li');
    expect(playExampleRow).not.toBeNull();
    expect([...playExampleRow!.querySelectorAll('kbd')].map((el) => el.textContent)).toEqual(['e']);

    // Tab and Shift+Tab remain trapped on the close button.
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(closeButton);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(closeButton);

    await userEvent.click(closeButton);
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape without leaking Escape, closes on ?, and closes only on backdrop clicks', async () => {
    const outerEscape = vi.fn();
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        outerEscape();
      }
    };
    document.addEventListener('keydown', onDocumentKeyDown);
    try {
      render(<DialogHarness />);
      const trigger = screen.getByRole('button', { name: 'Trigger' });

      // Escape closes without bubbling to outer listeners and restores focus.
      trigger.focus();
      await userEvent.keyboard('{Enter}');
      expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(outerEscape).not.toHaveBeenCalled();

      // `?` closes and restores focus.
      trigger.focus();
      await userEvent.keyboard('{Enter}');
      await userEvent.keyboard('?');
      expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Clicking inside the dialog content does not close; clicking the backdrop closes.
      trigger.focus();
      await userEvent.keyboard('{Enter}');
      const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
      await userEvent.click(screen.getByText('Show or hide shortcuts'));
      expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();

      fireEvent.click(dialog);
      expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener('keydown', onDocumentKeyDown);
    }
  });
});
