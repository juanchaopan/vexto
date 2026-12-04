'use client';

// The avatar button at the right of the top bar and the account menu it opens
// (.docs/design/screens.md, 账号菜单 and 浮层和对话框): Terms, License and Log out, in a small
// panel right below the button. Opening moves focus to the first button; Tab/Shift+Tab and
// ArrowUp/ArrowDown/Home/End cycle through the items; Escape closes and returns focus to the
// avatar button; pressing outside closes without stealing focus.
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { focusableElements, trapTabKey } from '../../../lib/ui/keyboard.ts';

export type AccountMenuProps = {
  /** The letters on the avatar button. */
  initials: string;
  onOpenTerms: () => void;
  onOpenLicense: () => void;
  onLogOut: () => void;
};

function moveMenuFocus(event: KeyboardEvent, panel: HTMLElement): void {
  const items = focusableElements(panel);
  if (items.length === 0) {
    return;
  }
  const active = panel.ownerDocument.activeElement as HTMLElement | null;
  const index = active ? items.indexOf(active) : -1;
  let next: number | null = null;
  if (event.key === 'Home') {
    next = 0;
  } else if (event.key === 'End') {
    next = items.length - 1;
  } else if (event.key === 'ArrowDown') {
    next = index < 0 ? 0 : (index + 1) % items.length;
  } else if (event.key === 'ArrowUp') {
    next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
  }
  if (next !== null) {
    event.preventDefault();
    items[next].focus();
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
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (event.key === 'Tab' && panel.current) {
        trapTabKey(event, panel.current);
      } else if (panel.current) {
        moveMenuFocus(event, panel.current);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, container, panel, close]);
}

export function AccountMenu({ initials, onOpenTerms, onOpenLicense, onLogOut }: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const avatar = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) {
      avatar.current?.focus();
    }
  }, []);

  useMenuFocusAndDismiss(open, container, panel, close);

  const choose = (action: () => void) => () => {
    setOpen(false);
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
        onClick={() => setOpen((value) => !value)}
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
