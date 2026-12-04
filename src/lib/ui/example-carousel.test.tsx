// Example carousel selection and control interaction behavior in a real browser.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  ExampleCarousel,
  type CarouselExample,
  type TextRangeChoice,
} from './example-carousel.tsx';
import { dragSelectWords, waitSelectionTurn } from './testing.ts';
import { dismissToast, ToastViewport } from './toast.tsx';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

const EXAMPLES: readonly CarouselExample[] = [
  {
    id: 'example-1',
    text: 'The new coating keeps the camera resilient in harsh desert conditions.',
    targetRanges: [[33, 42]],
  },
  {
    id: 'example-2',
    text: 'Resilient materials return to their shape after being bent or pressed.',
    targetRanges: [[0, 9]],
  },
];

const SHARED_PREFIX_EXAMPLES: readonly CarouselExample[] = [
  {
    id: 'shared-1',
    text: 'The new coating keeps the camera resilient.',
    targetRanges: [[33, 42]],
  },
  {
    id: 'shared-2',
    text: 'The old bridge stays resilient in winter.',
    targetRanges: [[21, 30]],
  },
];

function CarouselHarness({
  examples = EXAMPLES,
  onLookUp,
  onControlClick = vi.fn(),
}: {
  examples?: readonly CarouselExample[];
  onLookUp: (example: CarouselExample, range: TextRangeChoice) => void;
  onControlClick?: () => void;
}) {
  const [index, setIndex] = useState(0);
  return (
    <>
      <ExampleCarousel
        examples={examples}
        index={index}
        onIndexChange={setIndex}
        onLookUp={onLookUp}
        controls={
          <button type="button" onClick={onControlClick}>
            Refresh example
          </button>
        }
      />
      <button type="button">Outside action</button>
      <ToastViewport />
    </>
  );
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  act(() => {
    dismissToast();
  });
  cleanup();
});

describe('ExampleCarousel', () => {
  it('looks up a drag-selected phrase with its range in the example text', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    dragSelectWords(group, 'new', 'coating');

    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(1));
    expect(onLookUp).toHaveBeenCalledWith(EXAMPLES[0], { start: 4, end: 15 });
  });

  it('does not trigger another lookup when controls, example navigation, or external buttons are clicked while a selection remains', async () => {
    const onLookUp = vi.fn();
    const onControlClick = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} onControlClick={onControlClick} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    dragSelectWords(group, 'new', 'coating');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(1));

    await userEvent.click(within(group).getByRole('button', { name: 'Refresh example' }));
    await waitSelectionTurn();
    expect(onControlClick).toHaveBeenCalledTimes(1);
    expect(onLookUp).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Outside action' }));
    await waitSelectionTurn();
    expect(onLookUp).toHaveBeenCalledTimes(1);

    await userEvent.click(within(group).getByRole('button', { name: 'Next example' }));
    await waitSelectionTurn();
    expect(within(group).getByText('2 / 2')).toBeVisible();
    expect(onLookUp).toHaveBeenCalledTimes(1);

    await userEvent.click(within(group).getByRole('button', { name: 'Previous example' }));
    await waitSelectionTurn();
    expect(within(group).getByText('1 / 2')).toBeVisible();
    expect(onLookUp).toHaveBeenCalledTimes(1);
  });

  it('looks up a single tapped word with its range in the example text', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    await userEvent.click(within(group).getByText('coating'));

    expect(onLookUp).toHaveBeenCalledTimes(1);
    expect(onLookUp).toHaveBeenCalledWith(EXAMPLES[0], { start: 8, end: 15 });
  });

  it('looks up again when the selection range is adjusted and released', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    dragSelectWords(group, 'new', 'coating');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(1));
    expect(onLookUp).toHaveBeenNthCalledWith(1, EXAMPLES[0], { start: 4, end: 15 });

    dragSelectWords(group, 'new', 'keeps');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(2));
    expect(onLookUp).toHaveBeenNthCalledWith(2, EXAMPLES[0], { start: 4, end: 21 });
  });

  it('looks up the same phrase again after the selection is collapsed and re-selected', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    dragSelectWords(group, 'new', 'coating');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(1));

    window.getSelection()?.removeAllRanges();
    await waitSelectionTurn();

    dragSelectWords(group, 'new', 'coating');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(2));
    expect(onLookUp).toHaveBeenNthCalledWith(2, EXAMPLES[0], { start: 4, end: 15 });
  });

  it('does not trigger lookup when the carousel sits inside an inert container', async () => {
    const onLookUp = vi.fn();
    render(
      <div inert>
        <CarouselHarness onLookUp={onLookUp} />
      </div>,
    );
    const text = document.querySelector('[data-lookup-text]') as HTMLElement;

    dragSelectWords(text, 'new', 'coating');
    await waitSelectionTurn();

    expect(onLookUp).not.toHaveBeenCalled();
  });

  it('drops the selection when switching between examples that both start with non-target text', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness examples={SHARED_PREFIX_EXAMPLES} onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    dragSelectWords(group, 'new', 'coating');
    await waitFor(() => expect(onLookUp).toHaveBeenCalledTimes(1));
    expect(onLookUp).toHaveBeenCalledWith(SHARED_PREFIX_EXAMPLES[0], { start: 4, end: 15 });

    await userEvent.click(within(group).getByRole('button', { name: 'Next example' }));
    await waitSelectionTurn();
    expect(within(group).getByText('2 / 2')).toBeVisible();
    expect(onLookUp).toHaveBeenCalledTimes(1);

    await userEvent.click(within(group).getByText('2 / 2'));
    await waitSelectionTurn();
    expect(onLookUp).toHaveBeenCalledTimes(1);
  });

  it('ignores a touch gesture on a button text node followed by pointercancel and touchend while an unhandled selection exists', async () => {
    const onLookUp = vi.fn();
    render(<CarouselHarness onLookUp={onLookUp} />);
    const group = screen.getByRole('group', { name: 'Examples' });

    const startNode = within(group).getByText('new').firstChild as Text;
    const endNode = within(group).getByText('coating').firstChild as Text;
    window.getSelection()?.setBaseAndExtent(startNode, 0, endNode, endNode.length);
    await waitSelectionTurn();
    expect(onLookUp).not.toHaveBeenCalled();

    const button = within(group).getByRole('button', { name: 'Refresh example' });
    const buttonText = button.firstChild as Text;
    expect(buttonText.nodeType).toBe(Node.TEXT_NODE);
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    buttonText.dispatchEvent(new Event('touchstart', { bubbles: true }));
    button.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
    buttonText.dispatchEvent(new Event('touchend', { bubbles: true }));
    await waitSelectionTurn();

    expect(onLookUp).not.toHaveBeenCalled();
  });

  it('ignores clicks on heading or padding inside an external dialog while an unhandled selection exists', async () => {
    const onLookUp = vi.fn();
    render(
      <>
        <CarouselHarness onLookUp={onLookUp} />
        <div
          role="dialog"
          aria-label="External dialog"
          style={{ padding: 16 }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <h2>Dialog heading</h2>
        </div>
      </>,
    );
    const group = screen.getByRole('group', { name: 'Examples' });

    const startNode = within(group).getByText('new').firstChild as Text;
    const endNode = within(group).getByText('coating').firstChild as Text;
    window.getSelection()?.setBaseAndExtent(startNode, 0, endNode, endNode.length);
    await waitSelectionTurn();
    expect(onLookUp).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('heading', { name: 'Dialog heading' }));
    await waitSelectionTurn();
    expect(window.getSelection()?.isCollapsed).toBe(false);
    expect(onLookUp).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('dialog', { name: 'External dialog' }));
    await waitSelectionTurn();
    expect(window.getSelection()?.isCollapsed).toBe(false);
    expect(onLookUp).not.toHaveBeenCalled();
  });
});
