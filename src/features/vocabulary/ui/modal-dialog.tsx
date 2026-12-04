'use client';

// A modal dialog of the vocabulary (.docs/design/screens.md, 浮层和对话框): the delete confirmation
// and the replace question. It opens with `showModal()` over a translucent backdrop, so the rest
// of the page is inert and a notice is drawn inside it. Focus starts on Cancel, uses the site-wide
// `:focus-visible` ring, cycles within the dialog on Tab/Shift+Tab, and returns to the triggering
// element when the dialog closes while that element is still in the page. Escape is Cancel and is
// kept from also closing an explanation underneath. No animation.
import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { trapTabKey } from '../../../lib/ui/keyboard.ts';

export type ModalDialogProps = {
  title: string;
  onCancel: () => void;
  children: ReactNode;
  /** The main action's button. */
  action: ReactNode;
};

function restoreFocus(previous: HTMLElement | null, wasInside: boolean): void {
  if (!previous || previous === document.body || !previous.isConnected) {
    return;
  }
  const active = document.activeElement;
  if (wasInside || active === null || active === document.body) {
    previous.focus();
  }
}

export function ModalDialog({ title, onCancel, children, action }: ModalDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (element && !element.open) {
      element.showModal();
      cancel.current?.focus();
    }
    return () => {
      const wasInside =
        element !== null &&
        document.activeElement !== null &&
        element.contains(document.activeElement);
      element?.close();
      restoreFocus(previous, wasInside);
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className="m-auto w-[min(380px,calc(100%-30px))] rounded-[7px] border border-line bg-surface p-5 text-[13px] text-ink shadow-[0_16px_60px_#00000040] backdrop:bg-backdrop"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopPropagation();
          onCancel();
        } else if (event.key === 'Tab' && dialog.current) {
          trapTabKey(event, dialog.current);
        }
      }}
    >
      <h2 className="text-[17px] font-semibold">{title}</h2>
      {children}
      <div className="mt-[17px] flex justify-end gap-2">
        <Button ref={cancel} onClick={onCancel}>
          Cancel
        </Button>
        {action}
      </div>
    </dialog>
  );
}

export type DialogActionProps = {
  label: string;
  busy: boolean;
  danger?: boolean;
  onClick: () => void;
};

/** The dialog's main button; it spins and takes no second press while its request runs. */
export function DialogAction({ label, busy, danger = false, onClick }: DialogActionProps) {
  return (
    <Button
      variant={danger ? 'default' : 'primary'}
      className={danger ? 'border-danger bg-danger bg-none text-on-danger' : ''}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={onClick}
    >
      {busy ? <Icon name="loader-circle" spin /> : null}
      {label}
    </Button>
  );
}
