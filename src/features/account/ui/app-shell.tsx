'use client';

// The frame of every screen inside the application: the top bar above the screen's content, plus
// the global keyboard shortcuts (? to toggle the shortcuts modal, and g→a / g→v / g→m navigation
// chords within 800 ms, .docs/design/screens.md, 焦点与键鼠操作). The avatar shows the initials of
// the name on the Clerk account. The Vocabulary button counts the due and the new reviews of every
// mode that has reviews, added together (.docs/design/rules.md, 计数); until the counts are first
// known it shows none.
import { useUser } from '@clerk/nextjs';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  createKeyChord,
  hasModifier,
  hasOpenModalOrPopover,
  hasOpenOverlay,
  isPlainKey,
  isQuestionMarkKey,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import {
  useReviewCounts,
  type ModeCounts,
  type ReviewCounts,
} from '../../../lib/ui/review-counts.ts';
import { initialsOf } from '../domain/initials.ts';
import { useLogOut } from './account-queries.ts';
import { ShortcutsDialog } from './shortcuts-dialog.tsx';
import { TopBar } from './top-bar.tsx';

export type AppShellProps = {
  children: ReactNode;
};

const CHORD_TIMEOUT_MS = 800;

/** The counts of every mode added together. */
function totalCounts(counts: ReviewCounts | undefined): ModeCounts | undefined {
  if (!counts) {
    return undefined;
  }
  const modes = Object.values(counts);
  return {
    due: modes.reduce((sum, mode) => sum + mode.due, 0),
    new: modes.reduce((sum, mode) => sum + mode.new, 0),
  };
}

type GlobalShortcutRefs = {
  articlesLink: RefObject<HTMLAnchorElement | null>;
  vocabularyLink: RefObject<HTMLAnchorElement | null>;
  menuTrigger: RefObject<HTMLButtonElement | null>;
};

function handleQuestionMark(
  event: KeyboardEvent,
  shortcutsOpen: boolean,
  setShortcutsOpen: (open: boolean) => void,
): void {
  if (shortcutsOpen) {
    event.preventDefault();
    event.stopPropagation();
    setShortcutsOpen(false);
  } else if (!hasOpenModalOrPopover()) {
    event.preventDefault();
    setShortcutsOpen(true);
  }
}

function triggerChordTarget(follower: string, refs: GlobalShortcutRefs): boolean {
  if (follower === 'a') {
    refs.articlesLink.current?.click();
    return true;
  }
  if (follower === 'v') {
    refs.vocabularyLink.current?.click();
    return true;
  }
  if (follower === 'm') {
    refs.menuTrigger.current?.click();
    return true;
  }
  return false;
}

function handleNavigationChord(
  event: KeyboardEvent,
  chord: ReturnType<typeof createKeyChord>,
  refs: GlobalShortcutRefs,
): void {
  if (hasOpenOverlay()) {
    chord.clear();
    return;
  }
  if (!chord.isArmed()) {
    if (isPlainKey(event, 'g')) {
      chord.arm();
    }
    return;
  }
  const follower = chord.consume(event.key);
  if (!event.shiftKey && follower && triggerChordTarget(follower, refs)) {
    event.preventDefault();
  }
}

function useGlobalShortcuts(
  shortcutsOpen: boolean,
  setShortcutsOpen: (open: boolean) => void,
  refs: GlobalShortcutRefs,
) {
  const { articlesLink, vocabularyLink, menuTrigger } = refs;

  useEffect(() => {
    const chord = createKeyChord('g', CHORD_TIMEOUT_MS);
    const currentRefs: GlobalShortcutRefs = { articlesLink, vocabularyLink, menuTrigger };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) {
        return;
      }
      if (hasModifier(event) || isTextEditableTarget(event.target)) {
        chord.clear();
        return;
      }
      if (isQuestionMarkKey(event)) {
        chord.clear();
        handleQuestionMark(event, shortcutsOpen, setShortcutsOpen);
        return;
      }
      handleNavigationChord(event, chord, currentRefs);
    };

    // Capture phase ensures g→a / g→v / g→m navigation chords take precedence over page-level
    // single-key shortcuts (such as `a` in Reader or Vocabulary).
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      chord.dispose();
    };
  }, [shortcutsOpen, setShortcutsOpen, articlesLink, vocabularyLink, menuTrigger]);
}

export function AppShell({ children }: AppShellProps) {
  const router = useRouter();
  const { user } = useUser();
  const { logOut } = useLogOut();
  const counts = totalCounts(useReviewCounts());
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const articlesLinkRef = useRef<HTMLAnchorElement>(null);
  const vocabularyLinkRef = useRef<HTMLAnchorElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  useGlobalShortcuts(shortcutsOpen, setShortcutsOpen, {
    articlesLink: articlesLinkRef,
    vocabularyLink: vocabularyLinkRef,
    menuTrigger: menuTriggerRef,
  });

  return (
    <div className="mx-auto min-h-dvh max-w-[600px] bg-page">
      <TopBar
        counts={counts}
        initials={initialsOf(user?.fullName, user?.primaryEmailAddress?.emailAddress)}
        articlesLinkRef={articlesLinkRef}
        vocabularyLinkRef={vocabularyLinkRef}
        triggerRef={menuTriggerRef}
        onOpenTerms={() => router.push('/terms')}
        onOpenLicense={() => router.push('/license')}
        onLogOut={() => void logOut()}
      />
      {children}
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
