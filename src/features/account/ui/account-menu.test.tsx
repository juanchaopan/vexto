import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AccountMenu } from './account-menu.tsx';

afterEach(() => {
  cleanup();
});

function renderMenu() {
  const actions = { onOpenTerms: vi.fn(), onOpenLicense: vi.fn(), onLogOut: vi.fn() };
  render(
    <div>
      <p>Outside</p>
      <AccountMenu initials="AC" {...actions} />
    </div>,
  );
  return actions;
}

const avatar = () => screen.getByRole('button', { name: 'Account menu' });
const menu = () => screen.queryByRole('dialog', { name: 'Account' });

describe('AccountMenu', () => {
  it('shows the initials and opens Terms, License and Log out', async () => {
    renderMenu();
    expect(avatar()).toHaveTextContent('AC');
    expect(avatar()).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(avatar());

    expect(avatar()).toHaveAttribute('aria-expanded', 'true');
    expect([...(menu()?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Terms',
      'License',
      'Log out',
    ]);
  });

  it.each([
    ['Terms', 'onOpenTerms'],
    ['License', 'onOpenLicense'],
    ['Log out', 'onLogOut'],
  ] as const)('runs %s and closes the menu', async (item, action) => {
    const actions = renderMenu();
    await userEvent.click(avatar());

    await userEvent.click(screen.getByRole('button', { name: item }));

    expect(actions[action]).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it('closes when the person presses outside it without pulling focus back to the avatar', async () => {
    const actions = renderMenu();
    await userEvent.click(avatar());

    await userEvent.click(screen.getByText('Outside'));

    expect(menu()).toBeNull();
    expect(document.activeElement).not.toBe(avatar());
    expect(actions.onLogOut).not.toHaveBeenCalled();
  });

  it('focuses the first item, supports Arrow/Home/End and Tab cycling, and returns focus on Escape', async () => {
    const outerEscape = vi.fn();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        outerEscape();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    try {
      renderMenu();
      await userEvent.click(avatar());
      const terms = screen.getByRole('button', { name: 'Terms' });
      const license = screen.getByRole('button', { name: 'License' });
      const logOut = screen.getByRole('button', { name: 'Log out' });

      expect(document.activeElement).toBe(terms);

      await userEvent.keyboard('{ArrowDown}');
      expect(document.activeElement).toBe(license);

      await userEvent.keyboard('{ArrowDown}');
      expect(document.activeElement).toBe(logOut);

      await userEvent.keyboard('{ArrowDown}');
      expect(document.activeElement).toBe(terms);

      await userEvent.keyboard('{ArrowUp}');
      expect(document.activeElement).toBe(logOut);

      await userEvent.keyboard('{Home}');
      expect(document.activeElement).toBe(terms);

      await userEvent.keyboard('{End}');
      expect(document.activeElement).toBe(logOut);

      await userEvent.keyboard('{Tab}');
      expect(document.activeElement).toBe(terms);

      await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
      expect(document.activeElement).toBe(logOut);

      await userEvent.keyboard('{Escape}');
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(avatar());
      expect(outerEscape).not.toHaveBeenCalled();

      await userEvent.click(avatar());
      await userEvent.click(avatar());
      expect(menu()).toBeNull();
    } finally {
      document.removeEventListener('keydown', onKeyDown);
    }
  });

  it('ignores modified keys and yields keyboard control to an open modal dialog', async () => {
    renderMenu();
    await userEvent.click(avatar());
    const terms = screen.getByRole('button', { name: 'Terms' });
    expect(document.activeElement).toBe(terms);

    for (const init of [
      { key: 'ArrowDown', altKey: true },
      { key: 'End', ctrlKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      terms.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(terms);
    }

    const dialog = document.createElement('dialog');
    const modalButton = document.createElement('button');
    modalButton.type = 'button';
    modalButton.textContent = 'Confirm';
    dialog.append(modalButton);
    document.body.append(dialog);
    try {
      dialog.showModal();
      modalButton.focus();

      for (const key of ['ArrowDown', 'Tab', 'Escape']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        modalButton.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(document.activeElement).toBe(modalButton);
      expect(menu()).not.toBeNull();
    } finally {
      dialog.close();
      dialog.remove();
    }
  });
});
