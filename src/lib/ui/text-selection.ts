// Reports a finished non-collapsed text selection inside a container when a pointer or touch
// gesture ends. Gestures started on interactive controls or inside another lookup layer are
// ignored, and an unchanged selection that lingers from an earlier release is not reported again
// until the user adjusts its range or clears and selects again.
import { useEffect, useRef, type RefObject } from 'react';

const INTERACTIVE_TARGET = 'button, input, select, textarea, a, label, [role="button"]';

export type TextSelectionRange = {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
};

function sameSelection(previous: TextSelectionRange | null, current: TextSelectionRange): boolean {
  return (
    previous !== null &&
    previous.startContainer === current.startContainer &&
    previous.startOffset === current.startOffset &&
    previous.endContainer === current.endContainer &&
    previous.endOffset === current.endOffset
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

function selectionInside(container: HTMLElement): TextSelectionRange | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  return {
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

/**
 * Calls `onSelect` once when a pointer or touch gesture finishes with a new non-collapsed
 * selection inside `container`. Passing `undefined` disables tracking.
 */
export function useTextSelectionRelease(
  container: RefObject<HTMLElement | null>,
  onSelect: ((range: TextSelectionRange) => void) | undefined,
): void {
  const onSelectRef = useRef(onSelect);
  const enabled = Boolean(onSelect);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let lastHandled: TextSelectionRange | null = null;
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
      const current = selectionInside(container.current);
      if (!current) {
        lastHandled = null;
      } else if (!sameSelection(lastHandled, current)) {
        ignored = false;
      }
    };

    const readSelection = () => {
      const element = container.current;
      if (!element || element.closest('[inert]')) {
        return;
      }
      const current = selectionInside(element);
      if (!current) {
        lastHandled = null;
        return;
      }
      if (sameSelection(lastHandled, current)) {
        return;
      }
      lastHandled = current;
      onSelectRef.current?.(current);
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
