import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Popover } from './popover.tsx';

afterEach(() => {
  cleanup();
});

function AnchoredPopover({ anchorRect }: { anchorRect: DOMRect }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={(node) => {
          anchorRef.current = node;
          if (node) {
            vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(anchorRect);
          }
        }}
        type="button"
      >
        Anchor
      </button>
      <Popover anchor={anchorRef} label="Sample panel" width={220} onClose={() => undefined}>
        <button type="button" style={{ height: 80 }}>
          Action
        </button>
      </Popover>
    </>
  );
}

describe('Popover', () => {
  it('clamps top to SCREEN_MARGIN when the anchor is scrolled above the viewport', async () => {
    const aboveViewport = new DOMRect(100, -160, 100, 40);
    render(<AnchoredPopover anchorRect={aboveViewport} />);

    const dialog = screen.getByRole('dialog', { name: 'Sample panel' });
    await waitFor(() => expect(dialog.style.visibility).toBe('visible'));
    const top = Number.parseFloat(dialog.style.top);
    expect(top).toBeGreaterThanOrEqual(12);
    expect(top).toBe(12);
  });

  it('clamps top inside the viewport when the anchor is scrolled below the viewport', async () => {
    const belowViewport = new DOMRect(100, window.innerHeight + 200, 100, 40);
    render(<AnchoredPopover anchorRect={belowViewport} />);

    const dialog = screen.getByRole('dialog', { name: 'Sample panel' });
    await waitFor(() => expect(dialog.style.visibility).toBe('visible'));
    const top = Number.parseFloat(dialog.style.top);
    const expectedMaxTop = Math.max(12, window.innerHeight - dialog.offsetHeight - 12);
    expect(top).toBeGreaterThanOrEqual(12);
    expect(top).toBe(expectedMaxTop);
  });
});
