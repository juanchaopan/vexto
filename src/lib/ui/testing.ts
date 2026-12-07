// Shared helpers for component tests (browser text selection and navigator.audioSession stubs).
// Only test files import this module.
import { within } from '@testing-library/react';

/** Creates a non-collapsed drag selection from the first word through the last word and releases. */
export function dragSelectWords(container: HTMLElement, firstWord: string, lastWord: string): void {
  const startElement = within(container).getByText(firstWord);
  const endElement = within(container).getByText(lastWord);
  const startNode = startElement.firstChild as Text;
  const endNode = endElement.firstChild as Text;
  window.getSelection()?.setBaseAndExtent(startNode, 0, endNode, endNode.length);
  endElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
}

/** Waits past the deferred selection-release turn so any stray lookup would have fired. */
export function waitSelectionTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
}

export type FakeAudioSessionHandle = {
  session: { type: string };
  restore(): void;
};

/** Installs a configurable stand-in for `navigator.audioSession` and returns a restore handle. */
export function installFakeAudioSession(initialType = 'auto'): FakeAudioSessionHandle {
  const original = Object.getOwnPropertyDescriptor(navigator, 'audioSession');
  let currentType = initialType;
  const session = {
    get type() {
      return currentType;
    },
    set type(next: string) {
      currentType = next;
    },
  };
  Object.defineProperty(navigator, 'audioSession', {
    value: session,
    configurable: true,
  });
  return {
    session,
    restore() {
      if (original) {
        Object.defineProperty(navigator, 'audioSession', original);
      } else {
        Reflect.deleteProperty(navigator, 'audioSession');
      }
    },
  };
}
