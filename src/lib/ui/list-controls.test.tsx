import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, useState, type RefObject } from 'react';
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

function Filter({
  onApply,
  triggerRef,
}: {
  onApply: (values: string[]) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <>
      <p>Outside</p>
      <FilterControl
        title="Source"
        icon="building-2"
        options={options}
        selected={selected}
        triggerRef={triggerRef}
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

  it('navigates options with ArrowUp/ArrowDown, toggles with Space, and applies with Enter without hijacking Clear or Close', async () => {
    const onApply = vi.fn();
    const triggerRef = createRef<HTMLButtonElement | null>();
    render(<Filter onApply={onApply} triggerRef={triggerRef} />);
    const trigger = screen.getByRole('button', { name: 'Filter Source' });
    expect(triggerRef.current).toBe(trigger);

    triggerRef.current?.click();
    const openPanel = await waitFor(() => {
      const dialog = panel();
      expect(dialog).not.toBeNull();
      return dialog!;
    });
    const alpha = within(openPanel).getByRole('checkbox', { name: 'Alpha' });
    const beta = within(openPanel).getByRole('checkbox', { name: 'Beta' });
    const gamma = within(openPanel).getByRole('checkbox', { name: 'Gamma' });
    await waitFor(() => expect(document.activeElement).toBe(alpha));

    // Clamp at top, move down through all options and clamp at bottom.
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(alpha);
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(beta);
    await userEvent.keyboard(' ');
    expect(beta).toBeChecked();

    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(gamma);
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(gamma);
    await userEvent.keyboard(' ');
    expect(gamma).toBeChecked();

    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(beta);

    // Enter inside the option list applies and returns focus to the trigger.
    await userEvent.keyboard('{Enter}');
    expect(onApply).toHaveBeenCalledWith(['b', 'c']);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopen: Enter on Clear only clears drafts, and Enter on Close cancels without applying.
    triggerRef.current?.click();
    const reopened = await waitFor(() => {
      const dialog = panel();
      expect(dialog).not.toBeNull();
      return dialog!;
    });
    within(reopened).getByRole('button', { name: 'Clear' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(panel()).not.toBeNull();
    expect(within(reopened).getByRole('checkbox', { name: 'Beta' })).not.toBeChecked();
    expect(onApply).toHaveBeenCalledOnce();

    within(reopened).getByRole('button', { name: 'Close filter' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(panel()).toBeNull();
    expect(onApply).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it('discards unsaved checkbox changes on Escape and returns focus to the trigger', async () => {
    const onApply = vi.fn();
    render(<Filter onApply={onApply} />);
    const trigger = screen.getByRole('button', { name: 'Filter Source' });
    await userEvent.click(trigger);

    const openPanel = panel()!;
    const alpha = within(openPanel).getByRole('checkbox', { name: 'Alpha' });
    await waitFor(() => expect(document.activeElement).toBe(alpha));
    await userEvent.keyboard(' ');
    expect(alpha).toBeChecked();

    await userEvent.keyboard('{Escape}');
    expect(panel()).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(trigger).toHaveAttribute('aria-pressed', 'false');
  });
});

const fields = [
  { value: 'word', label: 'Word' },
  { value: 'next', label: 'Next' },
  { value: 'saved', label: 'Saved' },
] as const;

type Field = (typeof fields)[number]['value'];

function Sort({ triggerRef }: { triggerRef?: RefObject<HTMLButtonElement | null> }) {
  const [field, setField] = useState<Field>('word');
  const [direction, setDirection] = useState<SortDirection>('asc');
  return (
    <SortControl
      fields={fields}
      field={field}
      direction={direction}
      triggerRef={triggerRef}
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

  it('opens via triggerRef, moves across sort fields with ArrowDown/ArrowUp, and closes with Escape', async () => {
    const triggerRef = createRef<HTMLButtonElement | null>();
    render(<Sort triggerRef={triggerRef} />);
    const trigger = screen.getByRole('button', { name: 'Sort by Word, ascending' });
    expect(triggerRef.current).toBe(trigger);

    triggerRef.current?.click();
    const sort = await screen.findByRole('dialog', { name: 'Sort' });
    const wordRadio = within(sort).getByRole('radio', { name: 'Word' });
    const nextRadio = within(sort).getByRole('radio', { name: 'Next' });
    const savedRadio = within(sort).getByRole('radio', { name: 'Saved' });
    await waitFor(() => expect(document.activeElement).toBe(wordRadio));

    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => {
      expect(document.activeElement).toBe(nextRadio);
      expect(nextRadio).toBeChecked();
    });

    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => {
      expect(document.activeElement).toBe(savedRadio);
      expect(savedRadio).toBeChecked();
    });

    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() => {
      expect(document.activeElement).toBe(nextRadio);
      expect(nextRadio).toBeChecked();
    });

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Sort' })).toBeNull();
    const updatedTrigger = screen.getByRole('button', { name: 'Sort by Next, ascending' });
    expect(document.activeElement).toBe(updatedTrigger);
  });
});
