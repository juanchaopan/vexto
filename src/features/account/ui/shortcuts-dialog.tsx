'use client';

// The keyboard shortcuts reference modal (.docs/design/screens.md, 浮层和对话框, 93). Opens with
// `showModal()` over the translucent backdrop, focuses the close button, traps Tab/Shift+Tab,
// scrolls its grouped list inside the dialog body, and restores focus to the triggering element
// when closed by X, Escape, ?, or clicking the backdrop.
import { useEffect, useId, useRef } from 'react';
import { Button } from '../../../lib/ui/button.tsx';
import { Icon } from '../../../lib/ui/icon.tsx';
import { isQuestionMarkKey, trapTabKey } from '../../../lib/ui/keyboard.ts';

export type ShortcutsDialogProps = {
  open: boolean;
  onClose: () => void;
};

type KeyToken = { kind: 'key'; label: string } | { kind: 'sep'; label: string };

type ShortcutRow = {
  label: string;
  tokens: readonly KeyToken[];
};

type ShortcutGroup = {
  title: string;
  rows: readonly ShortcutRow[];
};

const k = (label: string): KeyToken => ({ kind: 'key', label });
const s = (label: string): KeyToken => ({ kind: 'sep', label });

const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'Global',
    rows: [
      { label: 'Show or hide shortcuts', tokens: [k('?')] },
      { label: 'Go to Articles', tokens: [k('g'), s('then'), k('a')] },
      { label: 'Go to Vocabulary', tokens: [k('g'), s('then'), k('v')] },
      { label: 'Open account menu', tokens: [k('g'), s('then'), k('m')] },
      { label: 'Close popover or dialog', tokens: [k('Esc')] },
    ],
  },
  {
    title: 'Articles',
    rows: [
      { label: 'Focus search', tokens: [k('/')] },
      { label: 'Move between articles', tokens: [k('↑'), k('↓')] },
      { label: 'Open focused article', tokens: [k('Enter')] },
      { label: 'Play focused or Play all', tokens: [k('p')] },
      { label: 'Source / Category / Sort', tokens: [k('f'), s('/'), k('c'), s('/'), k('s')] },
    ],
  },
  {
    title: 'Reader',
    rows: [
      { label: 'Play or pause article', tokens: [k('Space')] },
      { label: 'Previous / next sentence', tokens: [k('↑'), k('↓')] },
      { label: 'Analyze current sentence', tokens: [k('a')] },
      { label: 'Select words for lookup', tokens: [k('w')] },
      { label: 'Slower / faster / speed', tokens: [k('['), k(']'), s('/'), k('s')] },
      { label: 'Next article / back', tokens: [k('n'), s('/'), k('b')] },
    ],
  },
  {
    title: 'Lookup, Grammar & Word detail',
    rows: [
      { label: 'Play word / example', tokens: [k('p'), s('/'), k('e')] },
      { label: 'Previous / next example', tokens: [k('←'), k('→')] },
      { label: 'Refresh example or analysis', tokens: [k('r')] },
      { label: 'Save to Vocabulary', tokens: [k('s')] },
      { label: 'Nested word lookup', tokens: [k('w')] },
      { label: 'Back to Vocabulary', tokens: [k('b')] },
    ],
  },
  {
    title: 'Vocabulary',
    rows: [
      { label: 'Focus search', tokens: [k('/')] },
      { label: 'Switch status tabs', tokens: [k('1'), s('–'), k('4')] },
      { label: 'Move between words', tokens: [k('↑'), k('↓')] },
      { label: 'Review / Filters / Sort', tokens: [k('r'), s('/'), k('f'), s('/'), k('s')] },
      { label: 'Select mode / loaded', tokens: [k('x'), s('/'), k('a')] },
      { label: 'Delete / exit selection', tokens: [k('Del'), s('/'), k('Esc')] },
    ],
  },
  {
    title: 'Review',
    rows: [
      { label: 'Hold to record (Speak)', tokens: [k('Space')] },
      { label: 'Play example / recording', tokens: [k('e'), s('/'), k('p')] },
      { label: 'Replay in input (Spell)', tokens: [k('Shift'), s('+'), k('Enter')] },
      { label: 'Leave / focus input (Spell)', tokens: [k('Esc'), s('/'), k('i')] },
      { label: 'Choose option (Translate)', tokens: [k('1'), s('–'), k('4')] },
      { label: 'Switch example / lookup', tokens: [k('←'), k('→'), s('/'), k('w')] },
      { label: 'Submit, Next, or Retry', tokens: [k('Enter')] },
      { label: 'Return to Vocabulary', tokens: [k('Shift'), s('+'), k('Esc')] },
    ],
  },
];

const kbdClass =
  'inline-flex h-[22px] min-w-[22px] items-center justify-center rounded border border-b-2 border-line bg-page px-[5px] font-mono text-[11px] font-semibold text-ink';

function restoreFocus(previous: HTMLElement | null, wasInside: boolean): void {
  if (!previous || previous === document.body || !previous.isConnected) {
    return;
  }
  const active = document.activeElement;
  if (wasInside || active === null || active === document.body) {
    previous.focus();
  }
}

function ShortcutSection({ group }: { group: ShortcutGroup }) {
  return (
    <section aria-label={group.title} className="grid gap-1.5">
      <h3 className="m-0 text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
        {group.title}
      </h3>
      <ul className="m-0 grid list-none gap-1.5 p-0">
        {group.rows.map((row) => (
          <li
            key={row.label}
            className="flex items-center justify-between gap-3 text-[13px] leading-[1.35]"
          >
            <span>{row.label}</span>
            <span className="flex flex-none items-center gap-1">
              {row.tokens.map((token, index) =>
                token.kind === 'key' ? (
                  <kbd key={`${index}-${token.label}`} className={kbdClass}>
                    {token.label}
                  </kbd>
                ) : (
                  <span key={`${index}-${token.label}`} className="text-[11px] text-muted">
                    {token.label}
                  </span>
                ),
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ShortcutsDialogModal({ onClose }: { onClose: () => void }) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (element && !element.open) {
      element.showModal();
      closeButton.current?.focus();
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
      aria-labelledby={titleId}
      className="m-auto max-h-[min(760px,calc(100dvh-48px))] w-[min(366px,calc(100%-24px))] overflow-hidden rounded-[7px] border border-line bg-surface p-0 text-ink shadow-[0_16px_60px_#00000040] backdrop:bg-backdrop open:flex open:flex-col"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || (isQuestionMarkKey(event) && !event.repeat)) {
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopPropagation();
          onClose();
        } else if (event.key === 'Tab' && dialog.current) {
          trapTabKey(event, dialog.current);
        }
      }}
    >
      <div className="flex flex-none items-center justify-between gap-2 border-b border-line py-2 pr-2 pl-4">
        <h2 id={titleId} className="m-0 text-[15px] font-[650]">
          Keyboard shortcuts
        </h2>
        <Button
          ref={closeButton}
          variant="flat"
          shape="icon"
          aria-label="Close keyboard shortcuts"
          onClick={onClose}
        >
          <Icon name="x" />
        </Button>
      </div>
      <div className="grid min-h-0 flex-1 gap-3.5 overflow-y-auto px-4 pt-3 pb-4">
        {SHORTCUT_GROUPS.map((group) => (
          <ShortcutSection key={group.title} group={group} />
        ))}
      </div>
    </dialog>
  );
}

export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  return open ? <ShortcutsDialogModal onClose={onClose} /> : null;
}
