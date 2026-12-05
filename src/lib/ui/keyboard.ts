// Shared keyboard, focus-trap and overlay helpers (.docs/design/screens.md, 焦点与键鼠操作,
// 浮层和对话框). Used across popovers, menus, modal dialogs, lookup layers and page-level
// keyboard shortcuts.

const NON_TEXT_INPUT_TYPES = new Set(['range', 'button', 'checkbox', 'radio', 'submit', 'reset']);

const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const MODAL_SELECTOR = 'dialog[open]';
const MODAL_OR_POPOVER_SELECTOR = 'dialog[open], [role="dialog"]';
const FLOATING_LAYER_SELECTOR = '[data-lookup-layer], [data-grammar-layer]';
const OVERLAY_SELECTOR = 'dialog[open], [role="dialog"], [data-lookup-layer], [data-grammar-layer]';

function asElement(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object' || !('tagName' in target)) {
    return null;
  }
  return target as HTMLElement;
}

function isEditableContent(element: HTMLElement): boolean {
  if (typeof element.isContentEditable === 'boolean') {
    return element.isContentEditable;
  }
  const host = element.closest?.('[contenteditable]');
  return host !== null && host !== undefined && host.getAttribute('contenteditable') !== 'false';
}

/** Whether a keyboard event carries a Ctrl, Meta or Alt modifier. */
export function hasModifier(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

/**
 * Whether an event target is a text-entry control (text-like input, textarea, select or
 * contentEditable). Non-text inputs such as range sliders, checkboxes, radios and buttons return
 * false so controls like the article progress slider can cooperate with page shortcuts.
 */
export function isTextEditableTarget(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) {
    return false;
  }
  const tag = element.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (tag === 'INPUT') {
    const type = ((element as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return isEditableContent(element);
}

/** Whether an event target is a range slider (`<input type="range">`). */
export function isRangeInput(target: EventTarget | null): boolean {
  const element = asElement(target);
  return (
    element !== null &&
    element.tagName.toUpperCase() === 'INPUT' &&
    ((element as HTMLInputElement).type || '').toLowerCase() === 'range'
  );
}

/** Whether an event target sits inside a natively interactive or focusable control. */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  const element = asElement(target);
  return (
    element !== null &&
    typeof element.closest === 'function' &&
    element.closest(INTERACTIVE_SELECTOR) !== null
  );
}

function matchesAny(selector: string, root?: ParentNode): boolean {
  const scope = root ?? (typeof document === 'undefined' ? null : document);
  return scope !== null && scope.querySelector(selector) !== null;
}

/** Whether an open modal dialog is currently mounted. */
export function hasOpenModal(root?: ParentNode): boolean {
  return matchesAny(MODAL_SELECTOR, root);
}

/** Whether an open modal dialog or popover is currently mounted. */
export function hasOpenModalOrPopover(root?: ParentNode): boolean {
  return matchesAny(MODAL_OR_POPOVER_SELECTOR, root);
}

/** Whether any lookup explanation or sentence grammar floating layer is currently open. */
export function hasOpenFloatingLayer(root?: ParentNode): boolean {
  return matchesAny(FLOATING_LAYER_SELECTOR, root);
}

/** Whether any modal dialog, popover, lookup layer or sentence grammar layer is currently open. */
export function hasOpenOverlay(root?: ParentNode): boolean {
  return matchesAny(OVERLAY_SELECTOR, root);
}

function hasHiddenStyle(element: HTMLElement, container: HTMLElement): boolean {
  const view = element.ownerDocument?.defaultView;
  if (!view) {
    return false;
  }
  let current: HTMLElement | null = element;
  while (current && current !== container) {
    const style = view.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isHiddenInContainer(element: HTMLElement, container: HTMLElement): boolean {
  if (element.closest('[inert], [aria-hidden="true"], [hidden]')) {
    return true;
  }
  const isHiddenInput =
    element.tagName.toUpperCase() === 'INPUT' &&
    (element as HTMLInputElement).type.toLowerCase() === 'hidden';
  return isHiddenInput || hasHiddenStyle(element, container);
}

/**
 * Only one radio in a named group is a Tab stop: the checked one, or the first visible one when
 * none is checked. Keeping the rest out of the list prevents Tab from leaking past a radio group
 * at the end of a popover.
 */
function isRadioTabStop(radio: HTMLInputElement, candidates: readonly HTMLElement[]): boolean {
  const { name } = radio;
  if (!name) {
    return true;
  }
  const group = candidates.filter(
    (item): item is HTMLInputElement =>
      item.tagName.toUpperCase() === 'INPUT' &&
      (item as HTMLInputElement).type.toLowerCase() === 'radio' &&
      (item as HTMLInputElement).name === name,
  );
  const checked = group.find((item) => item.checked);
  return (checked ?? group[0]) === radio;
}

/** Visible, non-disabled, non-inert Tab-reachable elements inside `container`, in DOM order. */
export function focusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => element.tabIndex >= 0 && !isHiddenInContainer(element, container),
  );
  return candidates.filter((element) => {
    const isRadio =
      element.tagName.toUpperCase() === 'INPUT' &&
      (element as HTMLInputElement).type.toLowerCase() === 'radio';
    return !isRadio || isRadioTabStop(element as HTMLInputElement, candidates);
  });
}

function nextWrappedTarget(
  shiftKey: boolean,
  active: HTMLElement | null,
  container: HTMLElement,
  elements: readonly HTMLElement[],
): HTMLElement | null {
  const first = elements[0];
  const last = elements[elements.length - 1];
  if (!active || !container.contains(active)) {
    return shiftKey ? last : first;
  }
  if (shiftKey) {
    return active === first || active === container ? last : null;
  }
  return active === last ? first : null;
}

/**
 * Keeps Tab and Shift+Tab cycling within `container`. When focus is currently outside `container`,
 * Tab moves to its first focusable element and Shift+Tab moves to its last.
 */
export function trapTabKey(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
  container: HTMLElement,
): void {
  if (event.key !== 'Tab') {
    return;
  }
  const elements = focusableElements(container);
  if (elements.length === 0) {
    event.preventDefault();
    return;
  }
  const active = container.ownerDocument.activeElement as HTMLElement | null;
  const target = nextWrappedTarget(event.shiftKey, active, container, elements);
  if (target) {
    event.preventDefault();
    target.focus();
  }
}

/**
 * Drops focus after a mouse or touch click (`detail > 0`) while keeping keyboard activation
 * (`detail === 0`) untouched.
 */
export function blurOnPointerClick(event: { detail: number; currentTarget: HTMLElement }): void {
  if (event.detail > 0) {
    event.currentTarget.blur();
  }
}
