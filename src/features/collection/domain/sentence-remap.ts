// Pure sentence resplitting and timeline remapping for stored articles
// (.docs/design/rules.md, 存量文章的句子迁移). Re-splits an article's unchanged body_text into
// sentences with exact UTF-16 slice offsets and maps existing sentence audio timestamps onto the
// new boundaries via piecewise-linear character-range overlap.
import type { BodySentence, SentenceSplitter } from './article-body.ts';

export type ArticleSentenceState = 'preparing' | 'ready' | 'failed';

export type ExistingArticleSentence = {
  sentenceIndex: number;
  paragraphIndex: number;
  text: string;
  bodyStart: number;
  bodyEnd: number;
  startMs: number | null;
  endMs: number | null;
};

export type RemappedArticleSentence = ExistingArticleSentence;

export type RemapArticleSentencesInput = {
  bodyText: string;
  state: ArticleSentenceState;
  existingSentences: readonly ExistingArticleSentence[];
  audioDurationMs: number | null;
  splitParagraph: SentenceSplitter;
};

type TimedSentence = ExistingArticleSentence & {
  startMs: number;
  endMs: number;
};

function matchTokensAt(
  bodyText: string,
  tokens: readonly string[],
  start: number,
  paraEnd: number,
): number {
  let pos = start;
  for (let i = 0; i < tokens.length; i += 1) {
    if (i > 0) {
      while (pos < paraEnd && /\s/.test(bodyText[pos])) {
        pos += 1;
      }
    }
    const token = tokens[i];
    if (pos + token.length > paraEnd || !bodyText.startsWith(token, pos)) {
      return -1;
    }
    pos += token.length;
  }
  return pos;
}

function skipWhitespace(bodyText: string, start: number, paraEnd: number): number {
  let pos = start;
  while (pos < paraEnd && /\s/.test(bodyText[pos])) {
    pos += 1;
  }
  return pos;
}

function findTokensForward(
  bodyText: string,
  tokens: readonly string[],
  from: number,
  paraEnd: number,
): { bodyStart: number; bodyEnd: number } | null {
  let candidate = bodyText.indexOf(tokens[0], from);
  while (candidate !== -1 && candidate < paraEnd) {
    const end = matchTokensAt(bodyText, tokens, candidate, paraEnd);
    if (end !== -1) {
      return { bodyStart: candidate, bodyEnd: end };
    }
    candidate = bodyText.indexOf(tokens[0], candidate + 1);
  }
  return null;
}

/**
 * Locates a split sentence inside [searchCursor, paraEnd) of bodyText. Prefers an exact or
 * token-wise match at the current non-whitespace position before scanning forward, so repeated
 * sentences with non-canonical spacing cannot skip over the earlier occurrence.
 */
function locateSentenceInParagraph(
  bodyText: string,
  segment: string,
  searchCursor: number,
  paraEnd: number,
): { bodyStart: number; bodyEnd: number } {
  const pos = skipWhitespace(bodyText, searchCursor, paraEnd);
  if (pos + segment.length <= paraEnd && bodyText.startsWith(segment, pos)) {
    return { bodyStart: pos, bodyEnd: pos + segment.length };
  }
  const tokens = segment.split(/\s+/).filter(Boolean);
  const tokenEnd = matchTokensAt(bodyText, tokens, pos, paraEnd);
  if (tokenEnd !== -1) {
    return { bodyStart: pos, bodyEnd: tokenEnd };
  }
  const exactIndex = bodyText.indexOf(segment, pos);
  if (exactIndex !== -1 && exactIndex + segment.length <= paraEnd) {
    return { bodyStart: exactIndex, bodyEnd: exactIndex + segment.length };
  }
  const match = findTokensForward(bodyText, tokens, pos, paraEnd);
  if (match) {
    return match;
  }
  throw new Error('Could not locate split sentence within article body text.');
}

function resplitParagraph(
  bodyText: string,
  paraStart: number,
  paraEnd: number,
  paragraphIndex: number,
  splitParagraph: SentenceSplitter,
): BodySentence[] {
  const paragraph = bodyText.slice(paraStart, paraEnd);
  if (!paragraph.trim()) {
    return [];
  }
  const segments = splitParagraph(paragraph)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const sentences: BodySentence[] = [];
  let searchCursor = paraStart;
  for (const segment of segments) {
    const { bodyStart, bodyEnd } = locateSentenceInParagraph(
      bodyText,
      segment,
      searchCursor,
      paraEnd,
    );
    const previous = sentences[sentences.length - 1];
    // Adjacent sentences within a paragraph must be separated by a single space in bodyText so
    // reading and lookup context reconstruction stays identical to bodyText.
    if (previous && bodyText.slice(previous.bodyEnd, bodyStart) !== ' ') {
      previous.bodyEnd = bodyEnd;
      previous.text = bodyText.slice(previous.bodyStart, bodyEnd);
    } else {
      sentences.push({
        text: bodyText.slice(bodyStart, bodyEnd),
        paragraphIndex,
        bodyStart,
        bodyEnd,
      });
    }
    searchCursor = bodyEnd;
  }
  return sentences;
}

/**
 * Re-splits an existing bodyText across `\n\n`-separated paragraphs without modifying bodyText,
 * guaranteeing bodyText.slice(bodyStart, bodyEnd) === text for every returned sentence.
 */
export function resplitBodyText(
  bodyText: string,
  splitParagraph: SentenceSplitter,
): BodySentence[] {
  const sentences: BodySentence[] = [];
  let paragraphIndex = 0;
  let cursor = 0;
  while (cursor <= bodyText.length) {
    const separator = bodyText.indexOf('\n\n', cursor);
    const paraEnd = separator === -1 ? bodyText.length : separator;
    const own = resplitParagraph(bodyText, cursor, paraEnd, paragraphIndex, splitParagraph);
    if (own.length > 0) {
      sentences.push(...own);
      paragraphIndex += 1;
    }
    cursor = separator === -1 ? bodyText.length + 1 : separator + 2;
  }
  return sentences;
}

function toTimedSentences(existing: readonly ExistingArticleSentence[]): TimedSentence[] | null {
  if (existing.length === 0) {
    return null;
  }
  const timed: TimedSentence[] = [];
  for (const sentence of existing) {
    if (sentence.startMs === null || sentence.endMs === null) {
      return null;
    }
    timed.push({ ...sentence, startMs: sentence.startMs, endMs: sentence.endMs });
  }
  return timed.sort((a, b) => a.sentenceIndex - b.sentenceIndex);
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aEnd > bStart && aStart < bEnd;
}

function addCutsForOldSentence(
  oldSentence: TimedSentence,
  newSentences: readonly BodySentence[],
  cuts: Map<number, number>,
): void {
  const slices: { newIndex: number; len: number }[] = [];
  for (let i = 0; i < newSentences.length; i += 1) {
    const next = newSentences[i];
    if (rangesOverlap(oldSentence.bodyStart, oldSentence.bodyEnd, next.bodyStart, next.bodyEnd)) {
      const len =
        Math.min(next.bodyEnd, oldSentence.bodyEnd) -
        Math.max(next.bodyStart, oldSentence.bodyStart);
      slices.push({ newIndex: i, len });
    }
  }
  if (slices.length < 2) {
    return;
  }
  const rawTotal = slices.reduce((sum, slice) => sum + slice.len, 0);
  const totalLen = rawTotal > 0 ? rawTotal : slices.length;
  const durationMs = oldSentence.endMs - oldSentence.startMs;
  let cumulativeLen = 0;
  for (let j = 0; j < slices.length - 1; j += 1) {
    cumulativeLen += rawTotal > 0 ? slices[j].len : 1;
    const boundary = slices[j].newIndex;
    if (!cuts.has(boundary)) {
      cuts.set(boundary, oldSentence.startMs + Math.round((durationMs * cumulativeLen) / totalLen));
    }
  }
}

/**
 * Computes seamless cut timestamps between consecutive new sentences that split the same old
 * sentence, keyed by the earlier new sentence's index.
 */
function buildInternalCuts(
  sortedOld: readonly TimedSentence[],
  newSentences: readonly BodySentence[],
): Map<number, number> {
  const cuts = new Map<number, number>();
  for (const oldSentence of sortedOld) {
    addCutsForOldSentence(oldSentence, newSentences, cuts);
  }
  return cuts;
}

/**
 * Re-splits an article's sentences and maps existing audio timestamps onto the new sentence ranges.
 * Non-ready articles and articles without complete timings keep null timestamps; ready articles
 * preserve unchanged ranges, span merged fragments, split subdivided sentences proportionally by
 * character length, and clamp all results monotonically into [0, audioDurationMs].
 */
export function remapArticleSentences(
  input: RemapArticleSentencesInput,
): RemappedArticleSentence[] {
  const newSentences = resplitBodyText(input.bodyText, input.splitParagraph);
  const sortedOld = input.state === 'ready' ? toTimedSentences(input.existingSentences) : null;
  if (!sortedOld) {
    return newSentences.map((sentence, sentenceIndex) => ({
      sentenceIndex,
      paragraphIndex: sentence.paragraphIndex,
      text: sentence.text,
      bodyStart: sentence.bodyStart,
      bodyEnd: sentence.bodyEnd,
      startMs: null,
      endMs: null,
    }));
  }

  const limitMs = Math.max(0, input.audioDurationMs ?? sortedOld[sortedOld.length - 1].endMs);
  const cuts = buildInternalCuts(sortedOld, newSentences);
  let prevEndMs = 0;

  return newSentences.map((sentence, sentenceIndex) => {
    const overlapping = sortedOld.filter((oldSentence) =>
      rangesOverlap(
        oldSentence.bodyStart,
        oldSentence.bodyEnd,
        sentence.bodyStart,
        sentence.bodyEnd,
      ),
    );
    const startCut = cuts.get(sentenceIndex - 1);
    const endCut = cuts.get(sentenceIndex);
    const rawStartMs = startCut ?? (overlapping.length > 0 ? overlapping[0].startMs : prevEndMs);
    const startMs = Math.min(limitMs, Math.max(prevEndMs, rawStartMs));
    const rawEndMs =
      endCut ?? (overlapping.length > 0 ? overlapping[overlapping.length - 1].endMs : startMs);
    const endMs = Math.min(limitMs, Math.max(startMs, rawEndMs));
    prevEndMs = endMs;

    return {
      sentenceIndex,
      paragraphIndex: sentence.paragraphIndex,
      text: sentence.text,
      bodyStart: sentence.bodyStart,
      bodyEnd: sentence.bodyEnd,
      startMs,
      endMs,
    };
  });
}

/** Returns true when two sentence lists have identical indices, offsets, text and timings. */
export function sentencesMatch(
  existing: readonly ExistingArticleSentence[],
  remapped: readonly RemappedArticleSentence[],
): boolean {
  if (existing.length !== remapped.length) {
    return false;
  }
  return existing.every((row, index) => {
    const next = remapped[index];
    return (
      row.sentenceIndex === next.sentenceIndex &&
      row.paragraphIndex === next.paragraphIndex &&
      row.text === next.text &&
      row.bodyStart === next.bodyStart &&
      row.bodyEnd === next.bodyEnd &&
      row.startMs === next.startMs &&
      row.endMs === next.endMs
    );
  });
}
