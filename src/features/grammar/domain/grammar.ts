// Pure grammar-analysis rules (.docs/design/rules.md, 句子语法分析): the 19 fixed Chinese
// grammatical role labels, structural limits, span resolution from raw AI output into UTF-16
// half-open ranges [start, end) without splitting surrogate pairs, and validation of both raw
// model output and stored analyses. Every validation problem is written in English so a rejected
// answer can be sent back to the model for repair.

export const GRAMMAR_ROLES = [
  '主语',
  '谓语动词',
  '宾语',
  '间接宾语',
  '表语',
  '宾语补足语',
  '并列',
  '定语从句',
  '状语从句',
  '名词性从句',
  '现在分词短语（-ing）',
  '过去分词短语（-ed）',
  '不定式短语',
  '介词短语',
  '同位语',
  '插入语',
  '状语',
  '定语',
  '连词',
] as const;

export type GrammarRole = (typeof GRAMMAR_ROLES)[number];

/** A UTF-16 half-open range `[start, end)` within a sentence, never splitting a surrogate pair. */
export type GrammarRange = readonly [number, number];

export type GrammarTreeNode = {
  role: GrammarRole;
  start: number;
  end: number;
  noteZh: string | null;
  children: readonly GrammarTreeNode[];
};

export type SentenceGrammar = {
  chunks: readonly GrammarRange[];
  mainVerbs: readonly GrammarRange[];
  tree: readonly GrammarTreeNode[];
  translationZh: string;
};

/** Raw span reference emitted by the AI before the server resolves UTF-16 offsets. */
export type RawSpanRef = {
  text: string;
  occurrence: number;
};

/** Raw syntax-tree node emitted by the AI before role validation and UTF-16 offset resolution. */
export type RawTreeNode = {
  role: string;
  text: string;
  occurrence: number;
  noteZh: string | null;
  children: readonly RawTreeNode[];
};

/** Raw structured payload emitted by the AI for a sentence grammar analysis. */
export type RawGrammarOutput = {
  chunks: readonly string[];
  mainVerbs: readonly RawSpanRef[];
  tree: readonly RawTreeNode[];
  translationZh: string;
};

export const GRAMMAR_MIN_CHUNKS = 1;
export const GRAMMAR_MAX_CHUNKS = 12;
export const GRAMMAR_MIN_MAIN_VERBS = 1;
export const GRAMMAR_MAX_MAIN_VERBS = 4;
export const GRAMMAR_MAX_TREE_DEPTH = 4;
export const GRAMMAR_MAX_TREE_NODES = 30;
export const GRAMMAR_MAX_NOTE_LENGTH = 40;
export const GRAMMAR_MAX_TRANSLATION_LENGTH = 300;

const GRAMMAR_ROLE_SET: ReadonlySet<string> = new Set(GRAMMAR_ROLES);
const HAN = /\p{Script=Han}/u;
const WHITESPACE = /^\s$/u;

function tidy(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitsSurrogate(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  );
}

function isValidRange(sentence: string, start: number, end: number): boolean {
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    start < end &&
    end <= sentence.length &&
    !splitsSurrogate(sentence, start) &&
    !splitsSurrogate(sentence, end)
  );
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && WHITESPACE.test(text[index])) {
    index += 1;
  }
  return index;
}

/** Whether `value` is one of the 19 fixed Chinese grammatical role labels. */
export function isGrammarRole(value: string): value is GrammarRole {
  return GRAMMAR_ROLE_SET.has(value);
}

/**
 * Finds the 1-based `occurrence` of exact substring `text` in `sentence` as a UTF-16 range, or
 * returns `null` when `text` is empty/whitespace, `occurrence` is not a positive integer, the
 * match would split a UTF-16 surrogate pair, or fewer than `occurrence` matches exist.
 */
export function findSpanOccurrence(
  sentence: string,
  text: string,
  occurrence: number,
): GrammarRange | null {
  if (text.trim() === '' || !Number.isInteger(occurrence) || occurrence < 1) {
    return null;
  }
  let seen = 0;
  let from = 0;
  while (from <= sentence.length - text.length) {
    const found = sentence.indexOf(text, from);
    if (found === -1) {
      return null;
    }
    const end = found + text.length;
    if (isValidRange(sentence, found, end)) {
      seen += 1;
      if (seen === occurrence) {
        return [found, end];
      }
    }
    from = found + 1;
  }
  return null;
}

function matchChunks(
  sentence: string,
  chunks: readonly string[],
): { ranges: GrammarRange[]; problems: string[] } {
  const ranges: GrammarRange[] = [];
  const problems: string[] = [];
  let cursor = skipWhitespace(sentence, 0);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index].trim();
    if (chunk === '') {
      problems.push(`chunk ${index + 1} must not be empty`);
      return { ranges: [], problems };
    }
    cursor = skipWhitespace(sentence, cursor);
    const end = cursor + chunk.length;
    if (!sentence.startsWith(chunk, cursor) || !isValidRange(sentence, cursor, end)) {
      problems.push(`chunk ${index + 1} ("${chunk}") does not match the sentence in order`);
      return { ranges: [], problems };
    }
    ranges.push([cursor, end]);
    cursor = end;
  }
  if (skipWhitespace(sentence, cursor) !== sentence.length) {
    problems.push('chunks must cover the entire sentence');
    return { ranges: [], problems };
  }
  return { ranges, problems };
}

/**
 * Resolves 1–12 sense-group chunks left-to-right across `sentence`, ignoring only whitespace
 * between chunks (and any leading/trailing whitespace) while ensuring every non-whitespace
 * character of `sentence` is covered once in exact order.
 */
export function resolveChunks(
  sentence: string,
  chunks: readonly string[],
): { ranges: GrammarRange[]; problems: string[] } {
  if (chunks.length < GRAMMAR_MIN_CHUNKS || chunks.length > GRAMMAR_MAX_CHUNKS) {
    return {
      ranges: [],
      problems: [`chunks must have ${GRAMMAR_MIN_CHUNKS} to ${GRAMMAR_MAX_CHUNKS} items`],
    };
  }
  return matchChunks(sentence, chunks);
}

function hasOverlap(sortedRanges: readonly GrammarRange[]): boolean {
  for (let index = 1; index < sortedRanges.length; index += 1) {
    if (sortedRanges[index][0] < sortedRanges[index - 1][1]) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves 1–4 main-clause predicate verb spans in `sentence`, sorted by start offset and checked
 * to be non-overlapping.
 */
export function resolveMainVerbs(
  sentence: string,
  refs: readonly RawSpanRef[],
): { ranges: GrammarRange[]; problems: string[] } {
  const problems: string[] = [];
  if (refs.length < GRAMMAR_MIN_MAIN_VERBS || refs.length > GRAMMAR_MAX_MAIN_VERBS) {
    problems.push(
      `mainVerbs must have ${GRAMMAR_MIN_MAIN_VERBS} to ${GRAMMAR_MAX_MAIN_VERBS} items`,
    );
    return { ranges: [], problems };
  }
  const ranges: GrammarRange[] = [];
  refs.forEach((ref, index) => {
    const found = findSpanOccurrence(sentence, ref.text, ref.occurrence);
    if (found === null) {
      problems.push(
        `mainVerbs[${index}] ("${ref.text}", occurrence ${ref.occurrence}) was not found in the sentence`,
      );
    } else {
      ranges.push(found);
    }
  });
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (hasOverlap(sorted)) {
    problems.push('mainVerbs must not overlap');
  }
  return problems.length === 0 ? { ranges: sorted, problems: [] } : { ranges: [], problems };
}

type TreeWalkState = {
  totalNodes: number;
  hasPredicateVerb: boolean;
  exceededDepth: boolean;
  problems: string[];
};

function validateNoteZh(noteZh: string | null, problems: string[]): string | null {
  if (noteZh === null) {
    return null;
  }
  const trimmed = tidy(noteZh);
  if (trimmed === '') {
    problems.push('noteZh must be null or a non-empty note');
    return null;
  }
  if ([...trimmed].length > GRAMMAR_MAX_NOTE_LENGTH) {
    problems.push(`noteZh must have at most ${GRAMMAR_MAX_NOTE_LENGTH} characters`);
  }
  return trimmed;
}

function resolveNodeRole(role: string, state: TreeWalkState): GrammarRole | null {
  if (!isGrammarRole(role)) {
    state.problems.push(`unknown grammar role "${role}"`);
    return null;
  }
  if (role === '谓语动词') {
    state.hasPredicateVerb = true;
  }
  return role;
}

function resolveTreeNode(
  sentence: string,
  raw: RawTreeNode,
  depth: number,
  state: TreeWalkState,
): GrammarTreeNode | null {
  state.totalNodes += 1;
  if (depth > GRAMMAR_MAX_TREE_DEPTH && !state.exceededDepth) {
    state.exceededDepth = true;
    state.problems.push(`tree depth must be at most ${GRAMMAR_MAX_TREE_DEPTH}`);
  }
  const role = resolveNodeRole(raw.role, state);
  const span = findSpanOccurrence(sentence, raw.text, raw.occurrence);
  if (span === null) {
    state.problems.push(
      `tree node "${raw.text}" (occurrence ${raw.occurrence}) was not found in the sentence`,
    );
  }
  const noteZh = validateNoteZh(raw.noteZh, state.problems);
  const children = resolveTreeList(sentence, raw.children, depth + 1, state);
  if (role === null || span === null) {
    return null;
  }
  return { role, start: span[0], end: span[1], noteZh, children };
}

function resolveTreeList(
  sentence: string,
  nodes: readonly RawTreeNode[],
  depth: number,
  state: TreeWalkState,
): GrammarTreeNode[] {
  const resolved: GrammarTreeNode[] = [];
  for (const node of nodes) {
    const item = resolveTreeNode(sentence, node, depth, state);
    if (item !== null) {
      resolved.push(item);
    }
  }
  return resolved;
}

/**
 * Resolves and validates the syntax tree against `sentence`: non-empty top level, depth at most 4,
 * total node count at most 30, fixed role labels, at least one `谓语动词` node, valid sentence
 * spans, and optional Chinese notes up to 40 Unicode code points. Child spans are not required to
 * sit inside their parent span so post-modifiers can hang under the noun phrase they modify.
 */
export function resolveGrammarTree(
  sentence: string,
  nodes: readonly RawTreeNode[],
): { tree: GrammarTreeNode[]; problems: string[] } {
  if (nodes.length === 0) {
    return { tree: [], problems: ['tree must have at least one top-level node'] };
  }
  const state: TreeWalkState = {
    totalNodes: 0,
    hasPredicateVerb: false,
    exceededDepth: false,
    problems: [],
  };
  const tree = resolveTreeList(sentence, nodes, 1, state);
  if (state.totalNodes > GRAMMAR_MAX_TREE_NODES) {
    state.problems.push(
      `tree must have at most ${GRAMMAR_MAX_TREE_NODES} nodes, got ${state.totalNodes}`,
    );
  }
  if (!state.hasPredicateVerb) {
    state.problems.push('tree must include at least one "谓语动词" node');
  }
  return state.problems.length === 0
    ? { tree, problems: [] }
    : { tree: [], problems: state.problems };
}

function validateTranslationZh(translationZh: string, problems: string[]): string {
  const tidied = tidy(translationZh);
  if (tidied === '') {
    problems.push('translationZh must not be empty');
    return tidied;
  }
  if (!HAN.test(tidied)) {
    problems.push('translationZh must be written in Chinese');
  }
  if ([...tidied].length > GRAMMAR_MAX_TRANSLATION_LENGTH) {
    problems.push(`translationZh must have at most ${GRAMMAR_MAX_TRANSLATION_LENGTH} characters`);
  }
  return tidied;
}

/**
 * Resolves and validates a complete raw AI grammar output against `sentence`, returning the
 * normalized `SentenceGrammar` when every check passes or the list of reasons when any fails.
 */
export function resolveGrammarAnalysis(
  sentence: string,
  raw: RawGrammarOutput,
): { value: SentenceGrammar | null; problems: string[] } {
  const chunkResult = resolveChunks(sentence, raw.chunks);
  const verbResult = resolveMainVerbs(sentence, raw.mainVerbs);
  const treeResult = resolveGrammarTree(sentence, raw.tree);
  const translationProblems: string[] = [];
  const translationZh = validateTranslationZh(raw.translationZh, translationProblems);
  const problems = [
    ...chunkResult.problems,
    ...verbResult.problems,
    ...treeResult.problems,
    ...translationProblems,
  ];
  if (problems.length > 0) {
    return { value: null, problems };
  }
  return {
    value: {
      chunks: chunkResult.ranges,
      mainVerbs: verbResult.ranges,
      tree: treeResult.tree,
      translationZh,
    },
    problems: [],
  };
}

function storedChunkProblems(sentence: string, chunks: readonly GrammarRange[]): string[] {
  if (chunks.length < GRAMMAR_MIN_CHUNKS || chunks.length > GRAMMAR_MAX_CHUNKS) {
    return [`chunks must have ${GRAMMAR_MIN_CHUNKS} to ${GRAMMAR_MAX_CHUNKS} items`];
  }
  let cursor = skipWhitespace(sentence, 0);
  for (let index = 0; index < chunks.length; index += 1) {
    const [start, end] = chunks[index];
    cursor = skipWhitespace(sentence, cursor);
    if (!isValidRange(sentence, start, end) || start !== cursor) {
      return [`chunk ${index + 1} has an invalid range`];
    }
    if (sentence.slice(start, end).trim() === '') {
      return [`chunk ${index + 1} must not be blank`];
    }
    cursor = end;
  }
  if (skipWhitespace(sentence, cursor) !== sentence.length) {
    return ['chunks must cover the entire sentence'];
  }
  return [];
}

function storedMainVerbProblems(sentence: string, mainVerbs: readonly GrammarRange[]): string[] {
  if (mainVerbs.length < GRAMMAR_MIN_MAIN_VERBS || mainVerbs.length > GRAMMAR_MAX_MAIN_VERBS) {
    return [`mainVerbs must have ${GRAMMAR_MIN_MAIN_VERBS} to ${GRAMMAR_MAX_MAIN_VERBS} items`];
  }
  const problems: string[] = [];
  for (let index = 0; index < mainVerbs.length; index += 1) {
    const [start, end] = mainVerbs[index];
    if (!isValidRange(sentence, start, end)) {
      problems.push(`mainVerbs[${index}] has an invalid range`);
    } else if (index > 0 && start < mainVerbs[index - 1][1]) {
      problems.push('mainVerbs must be sorted and non-overlapping');
    }
  }
  return problems;
}

function walkStoredTree(
  sentence: string,
  nodes: readonly GrammarTreeNode[],
  depth: number,
  state: TreeWalkState,
): void {
  for (const node of nodes) {
    state.totalNodes += 1;
    if (depth > GRAMMAR_MAX_TREE_DEPTH && !state.exceededDepth) {
      state.exceededDepth = true;
      state.problems.push(`tree depth must be at most ${GRAMMAR_MAX_TREE_DEPTH}`);
    }
    resolveNodeRole(node.role, state);
    if (!isValidRange(sentence, node.start, node.end)) {
      state.problems.push('tree node has an invalid range');
    }
    validateNoteZh(node.noteZh, state.problems);
    walkStoredTree(sentence, node.children, depth + 1, state);
  }
}

function storedTreeProblems(sentence: string, tree: readonly GrammarTreeNode[]): string[] {
  if (tree.length === 0) {
    return ['tree must have at least one top-level node'];
  }
  const state: TreeWalkState = {
    totalNodes: 0,
    hasPredicateVerb: false,
    exceededDepth: false,
    problems: [],
  };
  walkStoredTree(sentence, tree, 1, state);
  if (state.totalNodes > GRAMMAR_MAX_TREE_NODES) {
    state.problems.push(
      `tree must have at most ${GRAMMAR_MAX_TREE_NODES} nodes, got ${state.totalNodes}`,
    );
  }
  if (!state.hasPredicateVerb) {
    state.problems.push('tree must include at least one "谓语动词" node');
  }
  return state.problems;
}

/**
 * Checks an already-resolved `SentenceGrammar` against `sentence`; returns an empty array when
 * every invariant holds, or the list of violations otherwise.
 */
export function validateStoredGrammar(sentence: string, analysis: SentenceGrammar): string[] {
  const problems = [
    ...storedChunkProblems(sentence, analysis.chunks),
    ...storedMainVerbProblems(sentence, analysis.mainVerbs),
    ...storedTreeProblems(sentence, analysis.tree),
  ];
  validateTranslationZh(analysis.translationZh, problems);
  return problems;
}
