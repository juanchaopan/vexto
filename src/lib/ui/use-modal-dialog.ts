'use client';

// Lifecycle hook for mounted modal `<dialog>` elements (.docs/design/screens.md, 浮层和对话框):
// opens with `showModal()`, moves initial focus into the dialog, closes on unmount, and restores
// focus to the previously focused element while it remains connected in the page.
import { useEffect, type RefObject } from 'react';

function restoreFocus(previous: HTMLElement | null, wasInside: boolean): void {
  if (!previous || previous === document.body || !previous.isConnected) {
    return;
  }
  const active = document.activeElement;
  if (wasInside || active === null || active === document.body) {
    previous.focus();
  }
}

/**
 * Opens `dialogRef` with `showModal()` on mount, focuses `initialFocusRef` if given, and closes
 * the dialog while restoring focus to the prior active element on unmount.
 */
export function useModalDialog(
  dialogRef: RefObject<HTMLDialogElement | null>,
  initialFocusRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const element = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (element && !element.open) {
      element.showModal();
      initialFocusRef?.current?.focus();
    }
    return () => {
      const wasInside =
        element !== null &&
        document.activeElement !== null &&
        element.contains(document.activeElement);
      element?.close();
      restoreFocus(previous, wasInside);
    };
  }, [dialogRef, initialFocusRef]);
}
