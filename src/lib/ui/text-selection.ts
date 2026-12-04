// Reports a finished non-collapsed text selection inside a container when a pointer or touch
// gesture ends. Gestures started on interactive controls or inside another lookup layer are
// ignored, and an unchanged selection that lingers from an earlier release is not reported again
// until the user adjusts its range or clears and selects again.
import { useEffect, useRef, type RefObject } from 'react';

const INTERACTIVE_TARGET = 'button, input, select, textarea, a, label, [role="button"]';

type SelectionInside = { selection: Selection; range: Range };

function rangeConnected(range: Range): boolean {
  return range.startContainer.isConnected && range.endContainer.isConnected;
}

function sameRange(previous: Range | null, current: Range): boolean {
  if (!previous || !rangeConnected(previous) || !rangeConnected(current)) {
    return false;
  }
  if (previous.startContainer.getRootNode() !== current.startContainer.getRootNode()) {
    return false;
  }
  return (
    previous.compareBoundaryPoints(Range.START_TO_START, current) === 0 &&
    previous.compareBoundaryPoints(Range.END_TO_END, current) === 0
  );
}

function isIgnoredGestureTarget(target: EventTarget | null, container: HTMLElement): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target.closest(INTERACTIVE_TARGET) !== null) {
    return true;
  }
  const layer = target.closest('[data-lookup-layer]');
  return layer !== null && !layer.contains(container);
}

function selectionInside(container: HTMLElement): SelectionInside | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode) {
    return null;
  }
  if (!container.contains(anchorNode) || !container.contains(focusNode)) {
    return null;
  }
  return { selection, range: selection.getRangeAt(0) };
}

/**
 * Calls `onSelect` once when a pointer or touch gesture finishes with a new non-collapsed
 * selection inside `container`. Passing `undefined` disables tracking.
 */
export function useTextSelectionRelease(
  container: RefObject<HTMLElement | null>,
  onSelect: ((selection: Selection) => void) | undefined,
): void {
  const onSelectRef = useRef(onSelect);
  const lastHandledRef = useRef<Range | null>(null);
  const enabled = Boolean(onSelect);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    if (!enabled) {
      lastHandledRef.current = null;
      return;
    }
    let ignored = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onGestureStart = (event: Event) => {
      if (container.current) {
        ignored = isIgnoredGestureTarget(event.target, container.current);
      }
    };

    const onSelectionChange = () => {
      if (!container.current) {
        return;
      }
      const inside = selectionInside(container.current);
      if (!inside) {
        lastHandledRef.current = null;
      } else if (!sameRange(lastHandledRef.current, inside.range)) {
        ignored = false;
      }
    };

    const readSelection = () => {
      const element = container.current;
      if (!element || element.closest('[inert]')) {
        return;
      }
      const inside = selectionInside(element);
      if (!inside) {
        lastHandledRef.current = null;
        return;
      }
      if (sameRange(lastHandledRef.current, inside.range)) {
        return;
      }
      lastHandledRef.current = inside.range.cloneRange();
      onSelectRef.current?.(inside.selection);
    };

    // Wait a turn so the browser finishes updating the selection after the pointer or touch ends.
    const onRelease = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        const skip = ignored;
        ignored = false;
        if (!skip) {
          readSelection();
        }
      }, 0);
    };

    const onCancel = () => {
      ignored = false;
    };

    const listeners: readonly [keyof DocumentEventMap, EventListener][] = [
      ['pointerdown', onGestureStart],
      ['touchstart', onGestureStart],
      ['selectionchange', onSelectionChange],
      ['pointerup', onRelease],
      ['touchend', onRelease],
      ['pointercancel', onCancel],
      ['touchcancel', onCancel],
    ];
    for (const [type, listener] of listeners) {
      document.addEventListener(type, listener);
    }

    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      for (const [type, listener] of listeners) {
        document.removeEventListener(type, listener);
      }
    };
  }, [container, enabled]);
}
