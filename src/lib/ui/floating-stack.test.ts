import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeGrammarCard,
  closeLookupLayers,
  focusGrammarCard,
  getLookupCount,
  isFloatingDismissHandled,
  isGrammarOpen,
  markFloatingDismissHandled,
  onCloseGrammarCard,
  onCloseLookupLayers,
  onFocusGrammarCard,
  setGrammarOpen,
  setLookupCount,
} from './floating-stack.ts';

afterEach(() => {
  setLookupCount(0);
  setGrammarOpen(false);
});

describe('floating-stack', () => {
  it('tracks lookup layer count and clamps negative values to zero', () => {
    expect(getLookupCount()).toBe(0);
    setLookupCount(2);
    expect(getLookupCount()).toBe(2);
    setLookupCount(-3);
    expect(getLookupCount()).toBe(0);
  });

  it('tracks whether a grammar card is open', () => {
    expect(isGrammarOpen()).toBe(false);
    setGrammarOpen(true);
    expect(isGrammarOpen()).toBe(true);
    setGrammarOpen(false);
    expect(isGrammarOpen()).toBe(false);
  });

  it('notifies and unsubscribes closeLookupLayers listeners', () => {
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = onCloseLookupLayers(first);
    const offSecond = onCloseLookupLayers(second);

    closeLookupLayers();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    offFirst();
    closeLookupLayers();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    offSecond();
  });

  it('notifies and unsubscribes closeGrammarCard and focusGrammarCard listeners', () => {
    const onClose = vi.fn();
    const onFocus = vi.fn();
    const offClose = onCloseGrammarCard(onClose);
    const offFocus = onFocusGrammarCard(onFocus);

    closeGrammarCard();
    focusGrammarCard();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onFocus).toHaveBeenCalledTimes(1);

    offClose();
    offFocus();
    closeGrammarCard();
    focusGrammarCard();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  it('marks individual dismiss events as handled so only one layer closes per event', () => {
    const first = new Event('pointerdown');
    const second = new Event('pointerdown');
    expect(isFloatingDismissHandled(first)).toBe(false);
    markFloatingDismissHandled(first);
    expect(isFloatingDismissHandled(first)).toBe(true);
    expect(isFloatingDismissHandled(second)).toBe(false);
  });
});
