import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import {
  blurEditableOnEscape,
  blurOnPointerClick,
  createKeyChord,
  focusableElements,
  hasModifier,
  hasOpenModal,
  hasOpenModalOrPopover,
  hasOpenOverlay,
  isComposingEvent,
  isInteractiveTarget,
  isPageShortcutIgnored,
  isPlainKey,
  isQuestionMarkKey,
  isRangeInput,
  isTextEditableTarget,
  moveFocusInList,
  trapTabKey,
  verticalStepDirection,
} from './keyboard.ts';

function dom(html: string) {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window;
}

describe('hasModifier', () => {
  it('returns false when no modifier is pressed and true for Ctrl, Meta or Alt', () => {
    expect(hasModifier({ ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(hasModifier({ ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
    expect(hasModifier({ ctrlKey: false, metaKey: true, altKey: false })).toBe(true);
    expect(hasModifier({ ctrlKey: false, metaKey: false, altKey: true })).toBe(true);
  });
});

describe('isComposingEvent', () => {
  it('returns true for isComposing, nativeEvent.isComposing, or keyCode 229 and false otherwise', () => {
    expect(isComposingEvent({ isComposing: false })).toBe(false);
    expect(
      isComposingEvent({ isComposing: false, nativeEvent: { isComposing: false }, keyCode: 27 }),
    ).toBe(false);
    expect(isComposingEvent({ isComposing: true })).toBe(true);
    expect(isComposingEvent({ isComposing: false, nativeEvent: { isComposing: true } })).toBe(true);
    expect(isComposingEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isComposingEvent({ isComposing: false, nativeEvent: { keyCode: 229 } })).toBe(true);
  });
});

describe('isTextEditableTarget', () => {
  it('distinguishes text-entry controls from non-text inputs and plain elements', () => {
    const { document } = dom(`
      <input id="text" type="text" />
      <input id="search" type="search" />
      <input id="range" type="range" />
      <input id="check" type="checkbox" />
      <input id="radio" type="radio" />
      <input id="btn" type="button" />
      <textarea id="area"></textarea>
      <select id="sel"><option>A</option></select>
      <div id="editable" contenteditable="true"><span id="child">hi</span></div>
      <div id="non-editable" contenteditable="false">no</div>
      <button id="button">Go</button>
    `);

    expect(isTextEditableTarget(null)).toBe(false);
    expect(isTextEditableTarget(document.getElementById('text'))).toBe(true);
    expect(isTextEditableTarget(document.getElementById('search'))).toBe(true);
    expect(isTextEditableTarget(document.getElementById('area'))).toBe(true);
    expect(isTextEditableTarget(document.getElementById('sel'))).toBe(true);
    expect(isTextEditableTarget(document.getElementById('editable'))).toBe(true);
    expect(isTextEditableTarget(document.getElementById('child'))).toBe(true);

    expect(isTextEditableTarget(document.getElementById('range'))).toBe(false);
    expect(isTextEditableTarget(document.getElementById('check'))).toBe(false);
    expect(isTextEditableTarget(document.getElementById('radio'))).toBe(false);
    expect(isTextEditableTarget(document.getElementById('btn'))).toBe(false);
    expect(isTextEditableTarget(document.getElementById('non-editable'))).toBe(false);
    expect(isTextEditableTarget(document.getElementById('button'))).toBe(false);
  });
});

describe('isInteractiveTarget', () => {
  it('matches interactive controls and their descendants, and ignores plain text containers', () => {
    const { document } = dom(`
      <button id="btn"><span id="btn-icon">x</span></button>
      <a id="link" href="/articles">Articles</a>
      <a id="bare-link">No href</a>
      <input id="range" type="range" />
      <div id="tab-zero" tabindex="0">Focusable</div>
      <div id="tab-neg" tabindex="-1">Programmatic</div>
      <p id="plain">Body</p>
    `);

    expect(isInteractiveTarget(null)).toBe(false);
    expect(isInteractiveTarget(document.getElementById('btn'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('btn-icon'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('link'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('range'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('tab-zero'))).toBe(true);

    expect(isInteractiveTarget(document.getElementById('bare-link'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('tab-neg'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('plain'))).toBe(false);
  });

  it('ignores disabled form controls and their descendants while matching enabled ones', () => {
    const { document } = dom(`
      <button id="btn-on">Go</button>
      <button id="btn-off" disabled><span id="btn-off-icon">x</span></button>
      <button id="btn-off-tab" disabled tabindex="0">Locked</button>
      <input id="input-on" type="text" />
      <input id="input-off" type="text" disabled />
      <select id="select-on"><option>A</option></select>
      <select id="select-off" disabled><option>A</option></select>
      <textarea id="textarea-on"></textarea>
      <textarea id="textarea-off" disabled></textarea>
      <fieldset disabled><button id="fieldset-btn">Inside</button></fieldset>
    `);

    expect(isInteractiveTarget(document.getElementById('btn-on'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('input-on'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('select-on'))).toBe(true);
    expect(isInteractiveTarget(document.getElementById('textarea-on'))).toBe(true);

    expect(isInteractiveTarget(document.getElementById('btn-off'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('btn-off-icon'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('btn-off-tab'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('input-off'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('select-off'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('textarea-off'))).toBe(false);
    expect(isInteractiveTarget(document.getElementById('fieldset-btn'))).toBe(false);
  });
});

describe('isRangeInput', () => {
  it('matches only <input type="range">', () => {
    const { document } = dom(`
      <input id="range" type="range" />
      <input id="text" type="text" />
      <button id="button">Go</button>
    `);

    expect(isRangeInput(null)).toBe(false);
    expect(isRangeInput(document.getElementById('range'))).toBe(true);
    expect(isRangeInput(document.getElementById('text'))).toBe(false);
    expect(isRangeInput(document.getElementById('button'))).toBe(false);
  });
});

describe('hasOpenModal, hasOpenModalOrPopover and hasOpenOverlay', () => {
  it('detects open modal dialogs, popovers and lookup layers separately', () => {
    const empty = dom('<p>Plain</p>').document;
    expect(hasOpenModal(empty)).toBe(false);
    expect(hasOpenModalOrPopover(empty)).toBe(false);
    expect(hasOpenOverlay(empty)).toBe(false);

    const closedDialog = dom('<dialog></dialog>').document;
    expect(hasOpenModal(closedDialog)).toBe(false);
    expect(hasOpenModalOrPopover(closedDialog)).toBe(false);
    expect(hasOpenOverlay(closedDialog)).toBe(false);

    const openDialog = dom('<dialog open></dialog>').document;
    expect(hasOpenModal(openDialog)).toBe(true);
    expect(hasOpenModalOrPopover(openDialog)).toBe(true);
    expect(hasOpenOverlay(openDialog)).toBe(true);

    const popover = dom('<section role="dialog"></section>').document;
    expect(hasOpenModal(popover)).toBe(false);
    expect(hasOpenModalOrPopover(popover)).toBe(true);
    expect(hasOpenOverlay(popover)).toBe(true);

    const lookup = dom('<section data-lookup-layer="true"></section>').document;
    expect(hasOpenModal(lookup)).toBe(false);
    expect(hasOpenModalOrPopover(lookup)).toBe(false);
    expect(hasOpenOverlay(lookup)).toBe(true);
  });
});

describe('focusableElements', () => {
  it('returns visible, enabled, non-inert controls and collapses named radio groups to one stop', () => {
    const { document } = dom(`
      <div id="box">
        <button id="ok">Ok</button>
        <button id="off" disabled>Off</button>
        <a id="link" href="#top">Top</a>
        <div inert><button id="inert-btn">Inert</button></div>
        <div aria-hidden="true"><button id="aria-hidden-btn">Hidden</button></div>
        <div style="display: none"><button id="display-none-btn">None</button></div>
        <button id="vis-hidden" style="visibility: hidden">Invisible</button>
        <input id="hidden-input" type="hidden" />
        <input id="r1" type="radio" name="speed" />
        <input id="r2" type="radio" name="speed" checked />
        <input id="r3" type="radio" name="speed" />
        <select id="sel"><option>One</option></select>
        <span id="neg" tabindex="-1">No</span>
        <span id="pos" tabindex="0">Yes</span>
      </div>
    `);

    const ids = focusableElements(document.getElementById('box')!).map((el) => el.id);
    expect(ids).toEqual(['ok', 'link', 'r2', 'sel', 'pos']);
  });
});

describe('trapTabKey', () => {
  it('cycles Tab from last to first, Shift+Tab from first to last, and pulls outside focus in', () => {
    const { document } = dom(`
      <button id="outside">Outside</button>
      <div id="panel">
        <button id="first">First</button>
        <button id="middle">Middle</button>
        <button id="last">Last</button>
      </div>
    `);
    const panel = document.getElementById('panel')!;
    const first = document.getElementById('first')!;
    const middle = document.getElementById('middle')!;
    const last = document.getElementById('last')!;
    const outside = document.getElementById('outside')!;

    last.focus();
    const forwardWrap = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };
    trapTabKey(forwardWrap, panel);
    expect(forwardWrap.preventDefault).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(first);

    const backwardWrap = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() };
    trapTabKey(backwardWrap, panel);
    expect(backwardWrap.preventDefault).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(last);

    middle.focus();
    const normalTab = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };
    trapTabKey(normalTab, panel);
    expect(normalTab.preventDefault).not.toHaveBeenCalled();

    outside.focus();
    const pullInForward = { key: 'Tab', shiftKey: false, preventDefault: vi.fn() };
    trapTabKey(pullInForward, panel);
    expect(pullInForward.preventDefault).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(first);

    outside.focus();
    const pullInBackward = { key: 'Tab', shiftKey: true, preventDefault: vi.fn() };
    trapTabKey(pullInBackward, panel);
    expect(pullInBackward.preventDefault).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(last);
  });
});

describe('blurOnPointerClick', () => {
  it('blurs on pointer clicks (detail > 0) and preserves focus on keyboard clicks (detail === 0)', () => {
    const { document } = dom('<button id="btn">Play</button>');
    const button = document.getElementById('btn')!;
    const blur = vi.spyOn(button, 'blur');

    blurOnPointerClick({ detail: 0, currentTarget: button });
    expect(blur).not.toHaveBeenCalled();

    blurOnPointerClick({ detail: 1, currentTarget: button });
    expect(blur).toHaveBeenCalledOnce();
  });
});

describe('isPlainKey', () => {
  const baseEvent = {
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    key: 'p',
  };

  it('matches unmodified single keys case-insensitively including punctuation and digits', () => {
    expect(isPlainKey(baseEvent, 'p')).toBe(true);
    expect(isPlainKey({ ...baseEvent, key: 'P' }, 'p')).toBe(true);
    expect(isPlainKey({ ...baseEvent, key: '/' }, '/')).toBe(true);
    expect(isPlainKey({ ...baseEvent, key: '[' }, '[')).toBe(true);
    expect(isPlainKey({ ...baseEvent, key: '3' }, '3')).toBe(true);
  });

  it('rejects prevented, shifted, modified, or non-matching keys', () => {
    expect(isPlainKey({ ...baseEvent, defaultPrevented: true }, 'p')).toBe(false);
    expect(isPlainKey({ ...baseEvent, shiftKey: true }, 'p')).toBe(false);
    expect(isPlainKey({ ...baseEvent, ctrlKey: true }, 'p')).toBe(false);
    expect(isPlainKey({ ...baseEvent, metaKey: true }, 'p')).toBe(false);
    expect(isPlainKey({ ...baseEvent, altKey: true }, 'p')).toBe(false);
    expect(isPlainKey({ ...baseEvent, key: 'e' }, 'p')).toBe(false);
  });
});

describe('isPageShortcutIgnored', () => {
  it('blocks prevented, modified, repeated, overlay-covered, and text-editable events', () => {
    const { document } = dom('<input id="field" type="text" /><button id="btn">Go</button>');
    const field = document.getElementById('field')!;
    const button = document.getElementById('btn')!;
    const base = {
      defaultPrevented: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      target: button,
    };

    expect(isPageShortcutIgnored(base, { root: document })).toBe(false);
    expect(isPageShortcutIgnored({ ...base, defaultPrevented: true }, { root: document })).toBe(
      true,
    );
    expect(isPageShortcutIgnored({ ...base, ctrlKey: true }, { root: document })).toBe(true);
    expect(isPageShortcutIgnored({ ...base, metaKey: true }, { root: document })).toBe(true);
    expect(isPageShortcutIgnored({ ...base, altKey: true }, { root: document })).toBe(true);
    expect(isPageShortcutIgnored({ ...base, repeat: true }, { root: document })).toBe(true);
    expect(
      isPageShortcutIgnored({ ...base, repeat: true }, { allowRepeat: true, root: document }),
    ).toBe(false);
    expect(isPageShortcutIgnored({ ...base, target: field }, { root: document })).toBe(true);

    const overlayDom = dom('<section data-lookup-layer="true"></section>').document;
    expect(isPageShortcutIgnored(base, { root: overlayDom })).toBe(true);
  });
});

describe('verticalStepDirection', () => {
  const baseEvent = {
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    key: 'ArrowDown',
  };

  it('maps plain ArrowDown/j to 1, ArrowUp/k to -1, and ignores shifted or modified keys', () => {
    expect(verticalStepDirection(baseEvent)).toBe(1);
    expect(verticalStepDirection({ ...baseEvent, key: 'j' })).toBe(1);
    expect(verticalStepDirection({ ...baseEvent, key: 'J' })).toBe(1);
    expect(verticalStepDirection({ ...baseEvent, key: 'ArrowUp' })).toBe(-1);
    expect(verticalStepDirection({ ...baseEvent, key: 'k' })).toBe(-1);
    expect(verticalStepDirection({ ...baseEvent, key: 'K' })).toBe(-1);

    expect(verticalStepDirection({ ...baseEvent, shiftKey: true })).toBeNull();
    expect(verticalStepDirection({ ...baseEvent, key: 'j', shiftKey: true })).toBeNull();
    expect(verticalStepDirection({ ...baseEvent, ctrlKey: true })).toBeNull();
    expect(verticalStepDirection({ ...baseEvent, defaultPrevented: true })).toBeNull();
    expect(verticalStepDirection({ ...baseEvent, key: 'ArrowLeft' })).toBeNull();
  });
});

describe('isQuestionMarkKey', () => {
  const baseEvent = {
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    key: '?',
  };

  it('matches unhandled ? with or without Shift and rejects modifiers or other keys', () => {
    expect(isQuestionMarkKey(baseEvent)).toBe(true);
    expect(isQuestionMarkKey({ ...baseEvent, defaultPrevented: true })).toBe(false);
    expect(isQuestionMarkKey({ ...baseEvent, ctrlKey: true })).toBe(false);
    expect(isQuestionMarkKey({ ...baseEvent, metaKey: true })).toBe(false);
    expect(isQuestionMarkKey({ ...baseEvent, altKey: true })).toBe(false);
    expect(isQuestionMarkKey({ ...baseEvent, key: '/' })).toBe(false);
  });
});

describe('blurEditableOnEscape', () => {
  it('blurs active text-entry targets on Escape and prevents default', () => {
    const { document } = dom('<input id="search" type="search" /><button id="btn">Go</button>');
    const input = document.getElementById('search')!;
    const button = document.getElementById('btn')!;
    input.focus();
    const blur = vi.spyOn(input, 'blur');
    const preventDefault = vi.fn();

    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: input,
        preventDefault,
      }),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(blur).toHaveBeenCalledOnce();

    expect(
      blurEditableOnEscape({
        key: 'Enter',
        defaultPrevented: false,
        target: input,
        preventDefault: vi.fn(),
      }),
    ).toBe(false);
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: true,
        target: input,
        preventDefault: vi.fn(),
      }),
    ).toBe(false);
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: button,
        preventDefault: vi.fn(),
      }),
    ).toBe(false);
  });

  it('yields when a modal dialog or popover is open', () => {
    const modalDom = dom('<dialog open><input id="in-modal" type="text" /></dialog>');
    const modalInput = modalDom.document.getElementById('in-modal')!;
    const modalPrevent = vi.fn();
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: modalInput,
        preventDefault: modalPrevent,
      }),
    ).toBe(false);
    expect(modalPrevent).not.toHaveBeenCalled();

    const popoverDom = dom('<section role="dialog"><input id="in-pop" type="text" /></section>');
    const popInput = popoverDom.document.getElementById('in-pop')!;
    const popPrevent = vi.fn();
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: popInput,
        preventDefault: popPrevent,
      }),
    ).toBe(false);
    expect(popPrevent).not.toHaveBeenCalled();
  });

  it('ignores Escape during active IME composition', () => {
    const { document } = dom('<input id="search" type="search" />');
    const input = document.getElementById('search')!;
    input.focus();
    const blur = vi.spyOn(input, 'blur');
    const preventDefault = vi.fn();

    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: input,
        preventDefault,
        isComposing: true,
      }),
    ).toBe(false);
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: input,
        preventDefault,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(false);
    expect(
      blurEditableOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        target: input,
        preventDefault,
        keyCode: 229,
      }),
    ).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(blur).not.toHaveBeenCalled();
  });
});

describe('moveFocusInList', () => {
  it('returns null for an empty list', () => {
    expect(moveFocusInList([], 1, null)).toBeNull();
  });

  it('focuses the first item when nothing in the list is active, moves relative to active or descendant, and clamps at bounds', () => {
    const { document } = dom(`
      <button id="outside">Outside</button>
      <div id="item-0" tabindex="0"><button id="child-0">Play</button></div>
      <div id="item-1" tabindex="0"><button id="child-1">Play</button></div>
      <div id="item-2" tabindex="0"><button id="child-2">Play</button></div>
    `);
    const items = [0, 1, 2].map((i) => document.getElementById(`item-${i}`)!);
    const scrollSpies = items.map((item) => {
      const spy = vi.fn();
      item.scrollIntoView = spy;
      return spy;
    });

    const outside = document.getElementById('outside')!;
    outside.focus();
    expect(moveFocusInList(items, 1)).toBe(items[0]);
    expect(document.activeElement).toBe(items[0]);
    expect(scrollSpies[0]).toHaveBeenCalledWith({ block: 'nearest' });

    // Clamps at start.
    expect(moveFocusInList(items, -1)).toBe(items[0]);
    expect(document.activeElement).toBe(items[0]);

    // Descendant focus resolves to its containing item.
    const child1 = document.getElementById('child-1')!;
    child1.focus();
    expect(moveFocusInList(items, 1)).toBe(items[2]);
    expect(document.activeElement).toBe(items[2]);
    expect(scrollSpies[2]).toHaveBeenCalledWith({ block: 'nearest' });

    // Clamps at end.
    expect(moveFocusInList(items, 1)).toBe(items[2]);
    expect(document.activeElement).toBe(items[2]);

    // Moves backward cleanly and honors explicit active parameter.
    expect(moveFocusInList(items, -1, items[2])).toBe(items[1]);
    expect(document.activeElement).toBe(items[1]);
    expect(moveFocusInList(items, -1, null)).toBe(items[0]);
  });
});

describe('createKeyChord', () => {
  it('arms, consumes follow-up keys, expires after timeout, and cleans up on clear/dispose', () => {
    vi.useFakeTimers();
    try {
      const chord = createKeyChord('g', 800);
      expect(chord.isArmed()).toBe(false);
      expect(chord.consume('a')).toBeNull();
      expect(chord.isArmed()).toBe(false);

      // Explicit arm and consume.
      chord.arm();
      expect(chord.isArmed()).toBe(true);
      expect(chord.consume('A')).toBe('a');
      expect(chord.isArmed()).toBe(false);

      // Leader consumed when disarmed arms the chord.
      expect(chord.consume('g')).toBeNull();
      expect(chord.isArmed()).toBe(true);
      expect(chord.consume('v')).toBe('v');
      expect(chord.isArmed()).toBe(false);

      // Expires after timeoutMs.
      chord.arm();
      vi.advanceTimersByTime(799);
      expect(chord.isArmed()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(chord.isArmed()).toBe(false);
      expect(chord.consume('m')).toBeNull();

      // Re-arming resets the timeout window.
      chord.arm();
      vi.advanceTimersByTime(600);
      chord.arm();
      vi.advanceTimersByTime(600);
      expect(chord.isArmed()).toBe(true);
      vi.advanceTimersByTime(200);
      expect(chord.isArmed()).toBe(false);

      // clear and dispose disarm and cancel timers cleanly.
      chord.arm();
      chord.clear();
      expect(chord.isArmed()).toBe(false);

      chord.arm();
      chord.dispose();
      expect(chord.isArmed()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
