// Pure English sentence refinement and conservative top-level semicolon splitting
// (.docs/design/rules.md, 整理一篇文章). Merges broken fragments from primary segmentation so
// abbreviations, enclosures and stray punctuation stay attached, never truncates long sentences,
// and splits top-level independent clauses at `; ` while leaving colon-introduced lists,
// enumeration lists, short fragments and citation lists intact.
import { countWords } from './article-body.ts';

const HAS_CONTENT = /[\p{L}\p{N}]/u;
const MIN_CLAUSE_WORDS = 3;
const ABBREV_TAIL_WINDOW = 32;
const ASCII_DIGIT = /[0-9]/;

// Titles and reference labels that always introduce a following name, number or example.
const CONTINUATION_ABBREV = /(?:^|[\s(["“])(?:dr|mr|mrs|ms|prof|p|pp|e\.g|i\.e|fig|vol|ch|vs)\.$/i;
// "No." acts as an abbreviation before numbers or lowercase continuations, not before new sentences.
const NUMBER_ABBREV = /(?:^|[\s(["“])no\.$/i;
const NUMBER_CONTINUATION_START = /^[\d\p{Ll})\]]/u;
// Abbreviations that can legitimately end a sentence; only merge on clear mid-sentence continuations.
const CONTEXT_ABBREV = /(?:^|[\s(["“])(?:u\.s|u\.k|etc|et\s+al|st|jr|sr)\.$/i;
const SINGLE_INITIAL = /(?:^|[\s(["“])\p{Lu}\.$/u;
const ONLY_INITIALS = /^[\s(["“]*\p{Lu}\.(?:\s+\p{Lu}\.)*$/u;
const CONTINUATION_INITIALS = /^\p{Lu}\.(?:\s+\p{Lu}\.)*$/u;
const INITIAL_START = /^\p{Lu}\.(?:\s|$)/u;
const CONTINUATION_START = /^[\p{Ll}\d,;)\]}”]/u;

const CLOSING_ENCLOSURE_START = /^[)\]}”]/;
const CITATION_TAIL = /^\d+(?:[-–—]\d+)?[)\]]\.?$/;
const LIST_CONJUNCTION_START = /^(?:and|or)\s/i;

const CITATION_CUE = /^(?:see(?:\s+also)?|cf\.?|e\.g\.?,?|i\.e\.?,?|compare|cited\s+in)\s+/i;
const LOCATOR_PART =
  /^(?:vol|no|ch|chap|sec|sect|fig|table|pp?|pages?|art|pt|par|para)\.?\s+[0-9a-zA-Z]+(?:[-–—][0-9a-zA-Z]+)?$/i;
const PAGE_RANGE = /^\d+(?:[-–—]\d+)?[a-z]?$/i;
const YEAR_PATTERN = /\b(?:1\d{3}|20\d{2})[a-z]?\b/;
const AUTHOR_WORD = /^\p{Lu}[\p{L}'’.-]*,?$/u;
const AUTHOR_CONNECTOR =
  /^(?:&|and|et|al\.?,?|de|da|di|du|del|della|la|le|van|von|der|den|ter|ten)$/i;

type EnclosureState = {
  parens: number;
  brackets: number;
  curlyQuotes: number;
  straightQuotes: number;
  prevChar: string;
};

type SentenceBuffer = {
  parts: string[];
  enclosure: EnclosureState;
  hasContent: boolean;
  onlyInitials: boolean;
  tail: string;
};

function createEnclosureState(): EnclosureState {
  return { parens: 0, brackets: 0, curlyQuotes: 0, straightQuotes: 0, prevChar: '' };
}

/**
 * Toggles straight quote parity unless `"` immediately follows a digit while outside quotes, where
 * it acts as an inch or arcsecond prime mark (e.g. `27"`, `37°46'30"`).
 */
function advanceStraightQuote(state: EnclosureState): void {
  if (state.straightQuotes % 2 === 1 || !ASCII_DIGIT.test(state.prevChar)) {
    state.straightQuotes += 1;
  }
}

/** Tracks paired enclosures; single quotes are ignored so English contractions stay neutral. */
function advanceEnclosure(state: EnclosureState, ch: string): void {
  switch (ch) {
    case '(':
      state.parens += 1;
      break;
    case ')':
      state.parens = Math.max(0, state.parens - 1);
      break;
    case '[':
      state.brackets += 1;
      break;
    case ']':
      state.brackets = Math.max(0, state.brackets - 1);
      break;
    case '“':
      state.curlyQuotes += 1;
      break;
    case '”':
      state.curlyQuotes = Math.max(0, state.curlyQuotes - 1);
      break;
    case '"':
      advanceStraightQuote(state);
      break;
  }
  state.prevChar = ch;
}

function advanceEnclosureText(state: EnclosureState, text: string): void {
  for (const ch of text) {
    advanceEnclosure(state, ch);
  }
}

function isBalanced(state: EnclosureState): boolean {
  return (
    state.parens === 0 &&
    state.brackets === 0 &&
    state.curlyQuotes === 0 &&
    state.straightQuotes % 2 === 0
  );
}

/**
 * Maintains a bounded suffix of the accumulated sentence for trailing abbreviation checks.
 * Truncated tails are prefixed with a letter so `^` anchors cannot match mid-word.
 */
function boundedTail(prevTail: string, piece: string): string {
  if (piece.length >= ABBREV_TAIL_WINDOW) {
    if (!prevTail && piece.length === ABBREV_TAIL_WINDOW) {
      return piece;
    }
    return `x${piece.slice(-(ABBREV_TAIL_WINDOW - 1))}`;
  }
  const combined = prevTail ? `${prevTail} ${piece}` : piece;
  if (combined.length <= ABBREV_TAIL_WINDOW) {
    return combined;
  }
  return `x${combined.slice(-(ABBREV_TAIL_WINDOW - 1))}`;
}

function createSentenceBuffer(piece: string): SentenceBuffer {
  const enclosure = createEnclosureState();
  advanceEnclosureText(enclosure, piece);
  return {
    parts: [piece],
    enclosure,
    hasContent: HAS_CONTENT.test(piece),
    onlyInitials: ONLY_INITIALS.test(piece),
    tail: boundedTail('', piece),
  };
}

function appendToSentenceBuffer(buffer: SentenceBuffer, piece: string): void {
  buffer.parts.push(piece);
  advanceEnclosure(buffer.enclosure, ' ');
  advanceEnclosureText(buffer.enclosure, piece);
  buffer.hasContent = buffer.hasContent || HAS_CONTENT.test(piece);
  buffer.onlyInitials = buffer.onlyInitials && CONTINUATION_INITIALS.test(piece);
  buffer.tail = boundedTail(buffer.tail, piece);
}

function endsWithAbbreviationContinuation(current: SentenceBuffer, next: string): boolean {
  const previous = current.tail;
  if (CONTINUATION_ABBREV.test(previous)) {
    return true;
  }
  if (NUMBER_ABBREV.test(previous)) {
    return NUMBER_CONTINUATION_START.test(next);
  }
  if (CONTEXT_ABBREV.test(previous)) {
    return CONTINUATION_START.test(next);
  }
  if (SINGLE_INITIAL.test(previous)) {
    return current.onlyInitials || CONTINUATION_START.test(next) || INITIAL_START.test(next);
  }
  return false;
}

function shouldMergeFragment(current: SentenceBuffer, next: string): boolean {
  if (!current.hasContent || !HAS_CONTENT.test(next) || !isBalanced(current.enclosure)) {
    return true;
  }
  if (CLOSING_ENCLOSURE_START.test(next) || CITATION_TAIL.test(next)) {
    return true;
  }
  return endsWithAbbreviationContinuation(current, next);
}

function mergeBrokenFragments(rawSegments: readonly string[]): string[] {
  const merged: string[] = [];
  let current: SentenceBuffer | null = null;
  for (const raw of rawSegments) {
    const piece = raw.trim();
    if (!piece) {
      continue;
    }
    if (!current) {
      current = createSentenceBuffer(piece);
    } else if (shouldMergeFragment(current, piece)) {
      appendToSentenceBuffer(current, piece);
    } else {
      merged.push(current.parts.join(' '));
      current = createSentenceBuffer(piece);
    }
  }
  if (current) {
    merged.push(current.parts.join(' '));
  }
  return merged;
}

/**
 * Finds indices of top-level `;` followed by whitespace before any top-level list-introducing `: `.
 * Colons without following whitespace (such as times `10:30` or URLs) do not block splitting.
 */
function findTopLevelSemicolons(sentence: string): number[] {
  const state = createEnclosureState();
  const positions: number[] = [];
  for (let i = 0; i < sentence.length; i += 1) {
    const ch = sentence[i];
    advanceEnclosure(state, ch);
    if (!isBalanced(state) || !/\s/.test(sentence[i + 1] ?? '')) {
      continue;
    }
    if (ch === ':') {
      break;
    }
    if (ch === ';') {
      positions.push(i);
    }
  }
  return positions;
}

function isLocatorOnly(text: string): boolean {
  const parts = text.split(/,\s*/);
  return parts.length > 0 && parts.every((part) => LOCATOR_PART.test(part.trim()));
}

function isAuthorList(text: string): boolean {
  if (!text) {
    return false;
  }
  const tokens = text.split(/\s+/);
  let hasAuthorWord = false;
  for (const token of tokens) {
    if (AUTHOR_WORD.test(token)) {
      hasAuthorWord = true;
    } else if (!AUTHOR_CONNECTOR.test(token)) {
      return false;
    }
  }
  return hasAuthorWord;
}

/** Strips trailing characters in `chars` (and optionally whitespace) in linear time. */
function trimTrailing(text: string, chars: string, includeWhitespace = false): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (!chars.includes(ch) && (!includeWhitespace || !/\s/.test(ch))) {
      break;
    }
    end -= 1;
  }
  return text.slice(0, end);
}

function isCitationSegment(segment: string): boolean {
  const cleaned = trimTrailing(segment.trim(), ';.,').trim().replace(CITATION_CUE, '');
  if (!cleaned || isLocatorOnly(cleaned)) {
    return true;
  }
  const match = YEAR_PATTERN.exec(cleaned);
  if (!match) {
    return false;
  }
  const before = trimTrailing(cleaned.slice(0, match.index), ',(', true).trim();
  const after = cleaned
    .slice(match.index + match[0].length)
    .replace(/^[\s),:]+/, '')
    .trim();
  if (!isAuthorList(before)) {
    return false;
  }
  return !after || PAGE_RANGE.test(after) || isLocatorOnly(after);
}

function shouldRejectSemicolonSplit(segments: readonly string[]): boolean {
  const isEnumerationList =
    segments.length >= 3 && segments.slice(1).some((part) => LIST_CONJUNCTION_START.test(part));
  if (isEnumerationList) {
    return true;
  }
  return segments.some((part) => countWords(part) < MIN_CLAUSE_WORDS || isCitationSegment(part));
}

function splitTopLevelSemicolons(sentence: string): string[] {
  const positions = findTopLevelSemicolons(sentence);
  if (positions.length === 0) {
    return [sentence];
  }
  const segments: string[] = [];
  let start = 0;
  for (const index of positions) {
    segments.push(sentence.slice(start, index + 1).trim());
    start = index + 1;
  }
  segments.push(sentence.slice(start).trim());
  return shouldRejectSemicolonSplit(segments) ? [sentence] : segments;
}

/**
 * Refines primary sentence segments of one paragraph: merges stray punctuation, unbalanced
 * enclosures and split abbreviations, then conservatively splits top-level independent clauses at
 * semicolons (keeping the semicolon on the preceding clause).
 */
export function refineParagraphSentences(rawSegments: readonly string[]): string[] {
  return mergeBrokenFragments(rawSegments).flatMap(splitTopLevelSemicolons);
}
