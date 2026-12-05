// Renders English text with each word wrapped in a tappable span carrying its `[start, end)`
// character offsets in the enclosing text (`data-word-start` / `data-word-end`), leaving spaces
// and punctuation untouched.
import type { ReactNode } from 'react';

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

/** Splits `text` into tappable word spans offset by `baseStart` and plain intervening text. */
export function renderTappableWords(text: string, baseStart = 0): ReactNode[] {
  const nodes: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(WORD)) {
    if (match.index > at) {
      nodes.push(text.slice(at, match.index));
    }
    const start = baseStart + match.index;
    nodes.push(
      <span key={start} data-word-start={start} data-word-end={start + match[0].length}>
        {match[0]}
      </span>,
    );
    at = match.index + match[0].length;
  }
  if (at < text.length) {
    nodes.push(text.slice(at));
  }
  return nodes;
}
