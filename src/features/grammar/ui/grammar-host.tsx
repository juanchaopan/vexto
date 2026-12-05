'use client';

// Hosts the sentence grammar card in the shared bottom floating layer stack
// (.docs/design/screens.md, 句子语法分析 and 焦点与键鼠操作). Provides the grammar bridge for the
// reader, closes on navigation or sign-out, and handles Escape and outside clicks whenever no
// lookup popover, modal dialog or popover sits above it.
import { useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { FloatingCardHost, KEEPS_FLOATING_CARD } from '../../../lib/ui/floating-card.tsx';
import {
  getLookupCount,
  isFloatingDismissHandled,
  markFloatingDismissHandled,
  onCloseGrammarCard,
  onFocusGrammarCard,
  useLookupCount,
} from '../../../lib/ui/floating-stack.ts';
import { provideGrammar } from '../../../lib/ui/grammar-bridge.ts';
import { hasModifier, hasOpenModalOrPopover } from '../../../lib/ui/keyboard.ts';
import { onSignOut } from '../../../lib/ui/sign-out-cleanup.ts';
import { GrammarLayer } from './grammar-layer.tsx';
import { closeGrammar, connectGrammar, openGrammar, useGrammarStore } from './grammar-store.ts';

function canDismissGrammar(event: Event): boolean {
  return (
    !isFloatingDismissHandled(event) &&
    useGrammarStore.getState().card !== null &&
    getLookupCount() === 0 &&
    !hasOpenModalOrPopover()
  );
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target;
  if (
    canDismissGrammar(event) &&
    target instanceof Element &&
    !target.closest(KEEPS_FLOATING_CARD)
  ) {
    markFloatingDismissHandled(event);
    closeGrammar(false);
  }
}

function handleGrammarKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || hasModifier(event) || event.key !== 'Escape') {
    return;
  }
  if (!canDismissGrammar(event)) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  markFloatingDismissHandled(event);
  closeGrammar(true);
}

function useGrammarInteractions() {
  useEffect(() => {
    document.addEventListener('pointerdown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleGrammarKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleGrammarKeyDown);
    };
  }, []);
}

export function GrammarHost() {
  const queryClient = useQueryClient();
  const pathname = usePathname();
  const router = useRouter();
  const card = useGrammarStore((state) => state.card);
  const lookupCount = useLookupCount();
  const sectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => connectGrammar(queryClient, () => router.push('/')), [queryClient, router]);

  useEffect(() => provideGrammar({ openGrammar }), []);

  useEffect(() => onCloseGrammarCard(() => closeGrammar(false)), []);

  useEffect(
    () =>
      onFocusGrammarCard(() => {
        if (!hasOpenModalOrPopover()) {
          sectionRef.current?.focus({ preventScroll: true });
        }
      }),
    [],
  );

  useEffect(() => onSignOut(() => closeGrammar(false)), []);

  useEffect(() => {
    closeGrammar(false);
    return () => closeGrammar(false);
  }, [pathname]);

  useGrammarInteractions();

  if (!card) {
    return null;
  }

  return (
    <FloatingCardHost zIndexClass="z-[19]">
      <GrammarLayer key={card.key} card={card} depth={lookupCount} sectionRef={sectionRef} />
    </FloatingCardHost>
  );
}
