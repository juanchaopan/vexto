import { cleanup, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FilterControl, SortControl, type SortDirection } from './list-controls.tsx';

afterEach(() => {
  cleanup();
});

const options = [
  { value: 'a', name: 'Alpha' },
  { value: 'b', name: 'Beta' },
  { value: 'c', name: 'Gamma' },
];

function Filter({ onApply }: { onApply: (values: string[]) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <>
      <p>Outside</p>
      <FilterControl
        title="Source"
        icon="building-2"
        options={options}
        selected={selected}
        onApply={(values) => {
          onApply(values);
          setSelected(values);
        }}
      />
    </>
  );
}

const panel = () => screen.queryByRole('dialog', { name: 'Filter Source' });

describe('FilterControl', () => {
  it('applies the checked options in their order and names them on the pressed button', async () => {
    const onApply = vi.fn();
    render(<Filter onApply={onApply} />);
    const button = screen.getByRole('button', { name: 'Filter Source' });
    expect(button).toHaveAttribute('aria-pressed', 'false');

    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(within(panel()!).getByRole('checkbox', { name: 'Gamma' }));
    await userEvent.click(within(panel()!).getByRole('checkbox', { name: 'Alpha' }));
    await userEvent.click(within(panel()!).getByRole('button', { name: 'Apply' }));

    expect(onApply).toHaveBeenCalledWith(['a', 'c']);
    expect(panel()).toBeNull();
    const pressed = screen.getByRole('button', { name: 'Filter Source, Alpha, Gamma' });
    expect(pressed).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(pressed);
  });

  it('clears the checks with Clear and changes nothing when closed without Apply', async () => {
    const onApply = vi.fn();
    render(<Filter onApply={onApply} />);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Source' }));
    await userEvent.click(within(panel()!).getByRole('checkbox', { name: 'Beta' }));
    await userEvent.click(within(panel()!).getByRole('button', { name: 'Apply' }));

    await userEvent.click(screen.getByRole('button', { name: 'Filter Source, Beta' }));
    expect(within(panel()!).getByRole('checkbox', { name: 'Beta' })).toBeChecked();
    await userEvent.click(within(panel()!).getByRole('button', { name: 'Clear' }));
    expect(within(panel()!).getByRole('checkbox', { name: 'Beta' })).not.toBeChecked();
    await userEvent.click(screen.getByText('Outside'));

    expect(panel()).toBeNull();
    expect(onApply).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Filter Source, Beta' })).toBeVisible();
  });

  it('closes with Escape, returns focus to the trigger and stops Escape from reaching listeners below', async () => {
    const outerEscape = vi.fn();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        outerEscape();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    try {
      render(<Filter onApply={vi.fn()} />);
      const trigger = screen.getByRole('button', { name: 'Filter Source' });
      await userEvent.click(trigger);
      await userEvent.keyboard('{Escape}');
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(outerEscape).not.toHaveBeenCalled();

      await userEvent.click(trigger);
      await userEvent.click(within(panel()!).getByRole('button', { name: 'Close filter' }));
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener('keydown', onKeyDown);
    }
  });

  it('traps Tab and Shift+Tab inside the open popover', async () => {
    render(<Filter onApply={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Source' }));
    const openPanel = panel()!;
    const closeButton = within(openPanel).getByRole('button', { name: 'Close filter' });
    const applyButton = within(openPanel).getByRole('button', { name: 'Apply' });

    applyButton.focus();
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(closeButton);

    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(applyButton);
  });

  it('yields Escape and Tab to an open modal dialog above the popover', async () => {
    render(<Filter onApply={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Source' }));
    expect(panel()).not.toBeNull();

    const dialog = document.createElement('dialog');
    const modalButton = document.createElement('button');
    modalButton.type = 'button';
    modalButton.textContent = 'Modal cancel';
    dialog.append(modalButton);
    document.body.append(dialog);
    try {
      dialog.showModal();
      modalButton.focus();

      const tabEvent = new KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      });
      modalButton.dispatchEvent(tabEvent);
      expect(tabEvent.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(modalButton);

      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      modalButton.dispatchEvent(escapeEvent);
      expect(escapeEvent.defaultPrevented).toBe(false);
      expect(panel()).not.toBeNull();
    } finally {
      dialog.close();
      dialog.remove();
    }
  });
});

const fields = [
  { value: 'word', label: 'Word' },
  { value: 'next', label: 'Next' },
] as const;

function Sort() {
  const [field, setField] = useState<'word' | 'next'>('word');
  const [direction, setDirection] = useState<SortDirection>('asc');
  return (
    <SortControl
      fields={fields}
      field={field}
      direction={direction}
      onField={setField}
      onDirection={setDirection}
    />
  );
}

describe('SortControl', () => {
  it('takes a field and a direction as soon as they are chosen', async () => {
    render(<Sort />);

    await userEvent.click(screen.getByRole('button', { name: 'Sort by Word, ascending' }));
    const sort = screen.getByRole('dialog', { name: 'Sort' });
    expect(within(sort).getByRole('radio', { name: 'Word' })).toBeChecked();
    expect(within(sort).getByRole('button', { name: 'Ascending' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(within(sort).getByRole('radio', { name: 'Next' }));
    await userEvent.click(within(sort).getByRole('button', { name: 'Descending' }));

    expect(within(sort).getByRole('button', { name: 'Descending' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(within(sort).getByRole('button', { name: 'Close sort' }));
    expect(screen.getByRole('button', { name: 'Sort by Next, descending' })).toBeVisible();
  });
});
