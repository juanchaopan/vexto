'use client';

// Where explanations appear (.docs/design/screens.md, 查词浮窗 and 嵌套浮窗): a stack of cards
// nearly as wide as the screen, their bottom just above the screen's bottom bar (the reader's
// player) or just above the screen's bottom edge without one, each as tall as its content. The
// host provides the lookup bridge, so the reader, card details and review questions open
// explanations and the Select words helper through it, and it shows the check on an explanation
// the vocabulary announces as saved.
//
// Pressing a blank part of the screen closes the top explanation without stealing focus; pressing
// text that can be looked up, a control or a panel does not. While no modal dialog or popover is
// open on top, Escape closes the top explanation (returning focus to the trigger when the last
// layer closes) and ArrowLeft/ArrowRight switch examples in the top ready explanation. Moving to
// another screen closes every explanation and the helper, and so does logging out, which also
// stops word audio.
import { useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { FloatingCardHost, KEEPS_FLOATING_CARD } from '../../../lib/ui/floating-card.tsx';
import {
  isFloatingDismissHandled,
  markFloatingDismissHandled,
  onCloseLookupLayers,
} from '../../../lib/ui/floating-stack.ts';
import {
  hasModifier,
  hasOpenModalOrPopover,
  isRangeInput,
  isTextEditableTarget,
} from '../../../lib/ui/keyboard.ts';
import { onSavedWord, provideLookup, useWordSaver } from '../../../lib/ui/lookup-bridge.ts';
import { onSignOut } from '../../../lib/ui/sign-out-cleanup.ts';
import { clearSpeechCache, stopSpeech } from '../../../lib/ui/speech-audio.ts';
import { showToast } from '../../../lib/ui/toast.tsx';
import { LookupLayer } from './lookup-layer.tsx';
import {
  closeAllLayers,
  closeTopLayer,
  connectLookups,
  lookUp,
  markSaved,
  showExample,
  useLookupStore,
  type Layer,
} from './lookup-store.ts';
import { closeSelectionTool, openSelectionTool, SelectionTool } from './selection-tool.tsx';

function closeEverything() {
  closeAllLayers();
  closeSelectionTool();
}

function arrowDelta(key: string): -1 | 1 | null {
  if (key === 'ArrowLeft') {
    return -1;
  }
  if (key === 'ArrowRight') {
    return 1;
  }
  return null;
}

function stepTopExample(top: Layer, delta: -1 | 1, event: KeyboardEvent): void {
  if (isTextEditableTarget(event.target) || isRangeInput(event.target)) {
    return;
  }
  const examples = top.status === 'ready' ? top.result?.examples : undefined;
  if (!examples || examples.length <= 1) {
    return;
  }
  event.preventDefault();
  const next = top.exampleIndex + delta;
  if (next >= 0 && next < examples.length) {
    showExample(top.key, next);
    showToast(`Example ${next + 1} of ${examples.length}`);
  }
}

function handleOutsidePointerDown(event: PointerEvent): void {
  const target = event.target;
  if (
    !isFloatingDismissHandled(event) &&
    useLookupStore.getState().layers.length > 0 &&
    !hasOpenModalOrPopover() &&
    target instanceof Element &&
    !target.closest(KEEPS_FLOATING_CARD)
  ) {
    markFloatingDismissHandled(event);
    closeTopLayer(false);
  }
}

function handleLookupKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || hasModifier(event) || isFloatingDismissHandled(event)) {
    return;
  }
  const top = useLookupStore.getState().layers.at(-1);
  if (!top) {
    return;
  }
  if (event.key === 'Escape') {
    if (!hasOpenModalOrPopover()) {
      event.preventDefault();
      event.stopPropagation();
      markFloatingDismissHandled(event);
      closeTopLayer(true);
    }
    return;
  }
  const delta = arrowDelta(event.key);
  if (delta !== null && !hasOpenModalOrPopover()) {
    stepTopExample(top, delta, event);
  }
}

function useLookupInteractions() {
  useEffect(() => {
    document.addEventListener('pointerdown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleLookupKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleLookupKeyDown);
    };
  }, []);
}

function Stack() {
  const layers = useLookupStore((state) => state.layers);
  const saver = useWordSaver();
  if (layers.length === 0) {
    return null;
  }
  return (
    <FloatingCardHost zIndexClass="z-20">
      {layers.map((layer, order) => (
        <LookupLayer
          key={layer.key}
          layer={layer}
          depth={layers.length - 1 - order}
          order={order}
          saver={saver}
        />
      ))}
    </FloatingCardHost>
  );
}

export function LookupHost() {
  const queryClient = useQueryClient();
  const pathname = usePathname();

  useEffect(() => connectLookups(queryClient), [queryClient]);

  useEffect(
    () =>
      provideLookup({
        lookUp: (target, nested = false) => lookUp(target, nested),
        openSelectionTool,
      }),
    [],
  );

  useEffect(() => onCloseLookupLayers(closeEverything), []);

  useEffect(() => onSavedWord(markSaved), []);

  useEffect(
    () =>
      onSignOut(() => {
        closeEverything();
        stopSpeech();
        clearSpeechCache(queryClient);
      }),
    [queryClient],
  );

  useEffect(() => {
    closeEverything();
    return () => closeEverything();
  }, [pathname]);

  useLookupInteractions();

  return (
    <>
      <Stack />
      <SelectionTool />
    </>
  );
}
