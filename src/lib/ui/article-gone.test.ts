import { describe, expect, it, vi } from 'vitest';
import { provideArticleGone, reportArticleGone } from './article-gone.ts';

describe('article-gone bridge', () => {
  it('returns false when no handler is registered', () => {
    expect(reportArticleGone('article-1')).toBe(false);
  });

  it('forwards to the registered handler until cleaned up', () => {
    const onGone = vi.fn();
    const remove = provideArticleGone(onGone);

    expect(reportArticleGone('article-1')).toBe(true);
    expect(onGone).toHaveBeenCalledExactlyOnceWith('article-1');

    remove();
    expect(reportArticleGone('article-2')).toBe(false);
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer handler when an older one cleans up', () => {
    const older = vi.fn();
    const newer = vi.fn();
    const removeOlder = provideArticleGone(older);
    const removeNewer = provideArticleGone(newer);

    removeOlder();
    expect(reportArticleGone('article-3')).toBe(true);
    expect(older).not.toHaveBeenCalled();
    expect(newer).toHaveBeenCalledExactlyOnceWith('article-3');

    removeNewer();
    expect(reportArticleGone('article-4')).toBe(false);
  });
});
