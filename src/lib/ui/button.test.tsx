import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import '../../app/globals.css';
import { Button } from './button.tsx';

afterEach(() => {
  cleanup();
});

const FOCUS_CASCADE_FIXTURE = `
  :root {
    --color-surface: rgb(255, 255, 255);
    --color-focus: rgb(16, 34, 61);
  }
  @layer utilities {
    .shadow-\\[0_1px_1px_\\#00000008\\] {
      box-shadow: 0 1px 1px #00000008;
    }
    .shadow-\\[0_10px_35px_\\#00000022\\] {
      box-shadow: 0 10px 35px #00000022;
    }
  }
`;

describe('Button focus-visible double-ring cascade', () => {
  it('renders the --color-surface halo on keyboard-focused default and primary buttons while preserving inset and ring-free rules', async () => {
    render(
      <>
        <style>{FOCUS_CASCADE_FIXTURE}</style>
        <Button variant="default">Default action</Button>
        <Button variant="primary">Primary action</Button>
        <button type="button" data-inset-focus>
          Inset action
        </button>
        <section
          aria-label="Floating card"
          data-focus-ring="none"
          tabIndex={-1}
          className="shadow-[0_10px_35px_#00000022]"
        >
          Card body
        </section>
      </>,
    );

    const defaultButton = screen.getByRole('button', { name: 'Default action' });
    const primaryButton = screen.getByRole('button', { name: 'Primary action' });
    const insetButton = screen.getByRole('button', { name: 'Inset action' });
    const card = screen.getByRole('region', { name: 'Floating card' });

    await userEvent.keyboard('{Tab}');
    expect(defaultButton).toHaveFocus();
    const defaultStyle = getComputedStyle(defaultButton);
    expect(defaultStyle.boxShadow).toContain('rgb(255, 255, 255)');
    expect(defaultStyle.boxShadow).toContain('0px 0px 0px 2px');
    expect(defaultStyle.outlineStyle).toBe('solid');
    expect(defaultStyle.outlineWidth).toBe('2px');
    expect(defaultStyle.outlineOffset).toBe('2px');

    await userEvent.keyboard('{Tab}');
    expect(primaryButton).toHaveFocus();
    const primaryStyle = getComputedStyle(primaryButton);
    expect(primaryStyle.boxShadow).toContain('rgb(255, 255, 255)');
    expect(primaryStyle.boxShadow).toContain('0px 0px 0px 2px');
    expect(primaryStyle.outlineStyle).toBe('solid');
    expect(primaryStyle.outlineOffset).toBe('2px');

    await userEvent.keyboard('{Tab}');
    expect(insetButton).toHaveFocus();
    const insetStyle = getComputedStyle(insetButton);
    expect(insetStyle.outlineOffset).toBe('-2px');
    expect(insetStyle.boxShadow).toBe('none');

    card.focus();
    expect(card).toHaveFocus();
    const cardStyle = getComputedStyle(card);
    expect(cardStyle.outlineStyle).toBe('none');
    expect(cardStyle.boxShadow).toContain('0px 10px 35px 0px');
  });
});
