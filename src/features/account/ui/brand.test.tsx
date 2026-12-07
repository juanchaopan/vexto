// Component tests for the vexto brand graphic mark and wordmark (.docs/design/screens.md, 视觉 & 顶栏).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Brand } from './brand.tsx';

afterEach(() => {
  cleanup();
});

describe('Brand', () => {
  it('renders the V-shaped acoustic bars SVG and wordmark by default at small size', () => {
    const { container } = render(<Brand />);

    expect(screen.getByText('vexto')).toBeVisible();
    expect(container.querySelector('b')).toBeNull();

    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('viewBox', '0 0 64 64');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg?.querySelectorAll('rect')).toHaveLength(6);
    expect(svg?.querySelectorAll('circle')).toHaveLength(1);
    expect(svg?.classList.contains('h-[26px]')).toBe(true);
    expect(svg?.classList.contains('w-[26px]')).toBe(true);
  });

  it('exposes role="img" and aria-label="vexto" without the wordmark when showName is false', () => {
    const { container } = render(<Brand showName={false} />);

    const mark = screen.getByRole('img', { name: 'vexto' });
    expect(mark).toBeVisible();
    expect(screen.queryByText('vexto')).toBeNull();
    expect(mark.textContent).toBe('');
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('uses 34x34 dimensions when size is big', () => {
    const { container } = render(<Brand size="big" />);

    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.classList.contains('h-[34px]')).toBe(true);
    expect(svg?.classList.contains('w-[34px]')).toBe(true);
    expect(screen.getByText('vexto')).toBeVisible();
  });

  it('assigns distinct linearGradient IDs across multiple instances on the same page', () => {
    const { container } = render(
      <div>
        <Brand showName={false} />
        <Brand size="big" />
      </div>,
    );

    const gradients = Array.from(container.querySelectorAll('linearGradient'));
    expect(gradients).toHaveLength(2);

    const ids = gradients.map((node) => node.getAttribute('id'));
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);

    const svgs = Array.from(container.querySelectorAll('svg'));
    expect(svgs[0]?.querySelector('rect')?.getAttribute('fill')).toBe(`url(#${ids[0]})`);
    expect(svgs[1]?.querySelector('rect')?.getAttribute('fill')).toBe(`url(#${ids[1]})`);
  });
});
