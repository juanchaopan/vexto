'use client';

// The avatar button at the right of the top bar and the account menu it opens
// (.docs/design/screens.md, 账号菜单 and 浮层和对话框): Terms, License and Log out, in a small
// panel right below the button. Opening moves focus to the first button; Tab/Shift+Tab and
// ArrowUp/ArrowDown/Home/End cycle through the items; Escape closes and returns focus to the
// avatar button; pressing outside closes without stealing focus.
import { useEffect, useId, useRef, type RefObject } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import {
  focusableElements,
  hasModifier,
  hasOpenModal,
  trapTabKey,
} from '../../../lib/ui/keyboard.ts';
import { usePopover } from '../../../lib/ui/popover.tsx';

export type AccountMenuProps = {
  /** The letters on the avatar button. */
  initials: string;
  onOpenTerms: () => void;
  onOpenLicense: () => void;
  onLogOut: () => void;
  /** Optional ref to the avatar button so global keyboard shortcuts can open the menu. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

const MENU_FOCUS_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End']);

function nextMenuIndex(key: string, index: number, length: number): number {
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return length - 1;
  }
  if (key === 'ArrowDown') {
    return index < 0 ? 0 : (index + 1) % length;
  }
  return index < 0 ? length - 1 : (index - 1 + length) % length;
}

function moveMenuFocus(event: KeyboardEvent, panel: HTMLElement): void {
  if (!MENU_FOCUS_KEYS.has(event.key)) {
    return;
  }
  const items = focusableElements(panel);
  if (items.length === 0) {
    return;
  }
  const active = panel.ownerDocument.activeElement as HTMLElement | null;
  const index = active ? items.indexOf(active) : -1;
  event.preventDefault();
  items[nextMenuIndex(event.key, index, items.length)].focus();
}

function handleMenuKeyDown(
  event: KeyboardEvent,
  panel: HTMLElement | null,
  close: (returnFocus: boolean) => void,
): void {
  if (hasOpenModal() || hasModifier(event)) {
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close(true);
    return;
  }
  if (!panel) {
    return;
  }
  if (event.key === 'Tab') {
    trapTabKey(event, panel);
  } else {
    moveMenuFocus(event, panel);
  }
}

function useMenuFocusAndDismiss(
  open: boolean,
  container: RefObject<HTMLDivElement | null>,
  panel: RefObject<HTMLElement | null>,
  close: (returnFocus: boolean) => void,
) {
  useEffect(() => {
    if (open && panel.current) {
      focusableElements(panel.current)[0]?.focus();
    }
  }, [open, panel]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) {
        close(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => handleMenuKeyDown(event, panel.current, close);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, container, panel, close]);
}

export function AccountMenu({
  initials,
  onOpenTerms,
  onOpenLicense,
  onLogOut,
  triggerRef,
}: AccountMenuProps) {
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const internalAvatar = useRef<HTMLButtonElement>(null);
  const avatar = triggerRef ?? internalAvatar;
  const panel = useRef<HTMLElement>(null);
  const { open, toggle, close } = usePopover(avatar);

  useMenuFocusAndDismiss(open, container, panel, close);

  const choose = (action: () => void) => () => {
    close(false);
    action();
  };

  return (
    <div ref={container} className="relative flex-none">
      <Button
        ref={avatar}
        variant="flat"
        className="size-11 rounded-full! border-line! bg-page! p-0 text-xs"
        aria-label="Account menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggle}
      >
        {initials}
      </Button>
      {open ? (
        <section
          ref={panel}
          id={panelId}
          role="dialog"
          aria-label="Account"
          className="absolute top-full right-0 z-30 mt-1.5 grid w-[220px] max-w-[calc(100vw-24px)] gap-1.5 rounded-md border border-line bg-surface p-2.5 text-[13px] shadow-[0_8px_26px_#00000024] [&>button]:w-full [&>button]:justify-start"
        >
          <Button onClick={choose(onOpenTerms)}>
            <Icon name="file-text" />
            Terms
          </Button>
          <Button onClick={choose(onOpenLicense)}>
            <Icon name="scale" />
            License
          </Button>
          <Button onClick={choose(onLogOut)}>
            <Icon name="log-out" />
            Log out
          </Button>
        </section>
      ) : null}
    </div>
  );
}
