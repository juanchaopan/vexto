// Helpers for component tests that drive browser text selection. Only test files import this
// module.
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
