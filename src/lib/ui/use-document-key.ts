'use client';

// Document-level keyboard event hooks. Handlers stay fresh through a layout-synced ref so the DOM
// listener attaches once while enabled rather than tearing down and re-attaching on every render.
import { useEffect, useLayoutEffect, useRef } from 'react';

export type DocumentKeyOptions = {
  /** Whether the listener is currently attached. Defaults to true. */
  enabled?: boolean;
  /** Whether to listen in the capture phase. Defaults to false. */
  capture?: boolean;
};

/** Subscribes `handler` to `document`'s `keydown` or `keyup` event without re-attaching on render. */
export function useDocumentKey(
  type: 'keydown' | 'keyup',
  handler: (event: KeyboardEvent) => void,
  options?: DocumentKeyOptions,
): void {
  const enabled = options?.enabled ?? true;
  const capture = options?.capture ?? false;
  const handlerRef = useRef(handler);
  const enabledRef = useRef(enabled);

  useLayoutEffect(() => {
    handlerRef.current = handler;
    enabledRef.current = enabled;
  }, [handler, enabled]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const listener = (event: KeyboardEvent) => {
      if (enabledRef.current) {
        handlerRef.current(event);
      }
    };
    document.addEventListener(type, listener, capture);
    return () => document.removeEventListener(type, listener, capture);
  }, [type, enabled, capture]);
}

/** Subscribes `handler` to `document`'s `keydown` event without re-attaching on render. */
export function useDocumentKeyDown(
  handler: (event: KeyboardEvent) => void,
  options?: DocumentKeyOptions,
): void {
  useDocumentKey('keydown', handler, options);
}
