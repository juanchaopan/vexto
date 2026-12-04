import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import {
  blurOnPointerClick,
  focusableElements,
  hasModifier,
  hasOpenModal,
  hasOpenModalOrPopover,
  hasOpenOverlay,
  isInteractiveTarget,
  isRangeInput,
  isTextEditableTarget,
  trapTabKey,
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
