// Reading and validating local JSON vocabulary cards for `task import-vocabulary`
// (.docs/design/rules.md, 本机导入词卡). Each entry is validated independently against the local
// import rules without enforcing the AI-lookup 8-20 word example bounds; error reasons are fixed
// safe codes that never include raw card text, file contents or paths.
import { randomInt, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SPEECH_TEXT_MAX_LENGTH } from '../../src/features/audio/domain/audio-asset.ts';
import {
  acceptedFormsWith,
  findTargetRanges,
  formProblems,
  meaningProblems,
} from '../../src/features/lookup/domain/explanation.ts';
import {
  lemmaKey,
  PARTS_OF_SPEECH,
  type PartOfSpeech,
  type TargetRange,
} from '../../src/features/lookup/domain/lookup-entry.ts';
import { SPELL_ANSWER_MAX_LENGTH } from '../../src/features/review/domain/spelling.ts';
import type { ReviewMode } from '../../src/features/vocabulary/domain/review-progress.ts';
import {
  distractorProblems,
  meaningKey,
  translationSet,
  type TranslationRandom,
  type TranslationSet,
} from '../../src/features/vocabulary/domain/translation-set.ts';
import { sha256Hex } from '../../src/lib/digest.ts';
import { stripControlChars } from './local-import-cli.ts';

/** Maximum normalized length of a locally imported example sentence, matching vexto-tts. */
export const EXAMPLE_MAX_CHARACTERS = SPEECH_TEXT_MAX_LENGTH;

/** Maximum number of accepted forms accepted on one locally imported card. */
export const MAX_IMPORT_ACCEPTED_FORMS = 50;

/** Maximum number of example sentences accepted on one locally imported card. */
export const MAX_IMPORT_EXAMPLES = 20;

const HAN = /\p{Script=Han}/u;
const CONTROL_CHAR = /\p{Cc}/u;
const PART_OF_SPEECH_SET = new Set<string>(PARTS_OF_SPEECH);

const rawCardSchema = z.strictObject({
  lemma: z.string(),
  pos: z.string(),
  meaningZh: z.string(),
  acceptedForms: z.array(z.string()),
  examples: z.array(z.string()),
  distractors: z.array(z.string()).optional(),
});

/** A failure whose message is safe to display: it holds no card text, emails or secrets. */
export class VocabularyImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VocabularyImportError';
  }
}

export type VocabularyInvalidReason =
  | 'invalid_shape'
  | 'invalid_lemma'
  | 'invalid_pos'
  | 'invalid_meaning'
  | 'invalid_forms'
  | 'invalid_examples'
  | 'duplicate_example'
  | 'missing_target_range'
  | 'invalid_distractors';

export type RawVocabularyEntry = {
  /** Safe display label (`item #1` or `<basename>#1`), never an absolute path or card text. */
  label: string;
  raw: unknown;
};

export type PreparedVocabularyExample = {
  position: number;
  text: string;
  targetRanges: TargetRange[];
  contentHash: string;
};

export type PreparedVocabularyCard = {
  lemma: string;
  lemmaKey: string;
  pos: PartOfSpeech;
  meaningZh: string;
  acceptedForms: string[];
  examples: PreparedVocabularyExample[];
  translationSet: TranslationSet | null;
  dedupKey: string;
};

export type PrepareVocabularyCardOutcome =
  { ok: true; card: PreparedVocabularyCard } | { ok: false; reason: VocabularyInvalidReason };

const defaultTranslationRandom: TranslationRandom = {
  id: () => randomUUID(),
  index: (below) => randomInt(below),
};

function tidy(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

function hasInvalidDatabaseText(raw: string, tidied: string): boolean {
  return !raw.isWellFormed() || CONTROL_CHAR.test(tidied);
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isJsonFileName(fileName: string): boolean {
  return path.extname(fileName).toLowerCase() === '.json';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPartOfSpeech(value: string): value is PartOfSpeech {
  return PART_OF_SPEECH_SET.has(value);
}

/**
 * Computes the idempotent deduplication key for a member's card:
 * `(lemma_key, pos, meaningKey(meaning_zh))`.
 */
export function cardDedupKey(key: string, pos: string, meaningZh: string): string {
  return `${key}\0${pos}\0${meaningKey(meaningZh)}`;
}

function parseJsonItems(text: string, sourceLabel: string): unknown[] {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new VocabularyImportError(`Invalid JSON in ${sourceLabel}.`);
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (isPlainObject(parsed)) {
    return [parsed];
  }
  throw new VocabularyImportError(`Expected a JSON object or array in ${sourceLabel}.`);
}

/**
 * Loads raw vocabulary entries from a single `.json` file or a directory of `.json` files.
 * Directory reads are non-recursive, ignore hidden files and subdirectories, and sort filenames
 * lexicographically. Throws `VocabularyImportError` on invalid input paths or invalid JSON.
 */
export async function readLocalVocabularyEntries(inputPath: string): Promise<RawVocabularyEntry[]> {
  const info = await stat(inputPath);
  if (info.isFile()) {
    if (!isJsonFileName(path.basename(inputPath))) {
      throw new VocabularyImportError('Input file must have a .json extension.');
    }
    const items = parseJsonItems(await readFile(inputPath, 'utf8'), 'input file');
    return items.map((raw, index) => ({ label: `item #${index + 1}`, raw }));
  }
  if (!info.isDirectory()) {
    throw new VocabularyImportError('Input path must be a .json file or a directory.');
  }

  const entries = await readdir(inputPath, { withFileTypes: true });
  const fileNames = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && isJsonFileName(entry.name))
    .map((entry) => entry.name)
    .sort(compareNames);

  if (fileNames.length === 0) {
    throw new VocabularyImportError('No .json files found in input directory.');
  }

  const result: RawVocabularyEntry[] = [];
  for (const fileName of fileNames) {
    const safeName = stripControlChars(fileName);
    const items = parseJsonItems(await readFile(path.join(inputPath, fileName), 'utf8'), safeName);
    items.forEach((raw, index) => {
      result.push({ label: `${safeName}#${index + 1}`, raw });
    });
  }
  return result;
}

function prepareExamples(
  rawExamples: readonly string[],
  acceptedForms: readonly string[],
):
  | { ok: true; examples: PreparedVocabularyExample[] }
  | { ok: false; reason: VocabularyInvalidReason } {
  if (rawExamples.length === 0 || rawExamples.length > MAX_IMPORT_EXAMPLES) {
    return { ok: false, reason: 'invalid_examples' };
  }
  const seen = new Set<string>();
  const prepared: PreparedVocabularyExample[] = [];
  for (let index = 0; index < rawExamples.length; index += 1) {
    const rawExample = rawExamples[index];
    const text = tidy(rawExample);
    if (
      text === '' ||
      hasInvalidDatabaseText(rawExample, text) ||
      HAN.test(text) ||
      text.length > EXAMPLE_MAX_CHARACTERS
    ) {
      return { ok: false, reason: 'invalid_examples' };
    }
    const lowered = text.toLowerCase();
    if (seen.has(lowered)) {
      return { ok: false, reason: 'duplicate_example' };
    }
    seen.add(lowered);
    const targetRanges = findTargetRanges(text, acceptedForms);
    if (targetRanges.length === 0) {
      return { ok: false, reason: 'missing_target_range' };
    }
    prepared.push({
      position: index,
      text,
      targetRanges,
      contentHash: sha256Hex(text),
    });
  }
  return { ok: true, examples: prepared };
}

function prepareTranslation(
  pos: PartOfSpeech,
  meaningZh: string,
  distractors: readonly string[] | undefined,
  skipModes: readonly ReviewMode[],
  random: TranslationRandom,
):
  | { ok: true; translationSet: TranslationSet | null }
  | { ok: false; reason: VocabularyInvalidReason } {
  if (skipModes.includes('translate')) {
    return { ok: true, translationSet: null };
  }
  if (distractors === undefined) {
    return { ok: false, reason: 'invalid_distractors' };
  }
  const tidied = distractors.map(tidy);
  if (
    distractors.some((rawItem, index) => hasInvalidDatabaseText(rawItem, tidied[index])) ||
    tidied.some((item) => meaningProblems(item).length > 0) ||
    distractorProblems(meaningZh, tidied).length > 0
  ) {
    return { ok: false, reason: 'invalid_distractors' };
  }
  return { ok: true, translationSet: translationSet({ pos, meaningZh }, tidied, random) };
}

/**
 * Validates and prepares one raw vocabulary card object according to the local import rules.
 * Never throws on an invalid card; returns a safe reason code instead.
 */
export function prepareVocabularyCard(
  raw: unknown,
  options: { skipModes: readonly ReviewMode[]; random?: TranslationRandom },
): PrepareVocabularyCardOutcome {
  const parsed = rawCardSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_shape' };
  }
  const data = parsed.data;

  const lemma = tidy(data.lemma);
  if (
    lemma === '' ||
    lemma.length > SPELL_ANSWER_MAX_LENGTH ||
    formProblems(lemma, [lemma]).length > 0
  ) {
    return { ok: false, reason: 'invalid_lemma' };
  }

  if (!isPartOfSpeech(data.pos)) {
    return { ok: false, reason: 'invalid_pos' };
  }
  const pos = data.pos;

  const meaningZh = tidy(data.meaningZh);
  if (
    meaningZh === '' ||
    hasInvalidDatabaseText(data.meaningZh, meaningZh) ||
    meaningProblems(meaningZh).length > 0
  ) {
    return { ok: false, reason: 'invalid_meaning' };
  }

  if (data.acceptedForms.length === 0 || data.acceptedForms.length > MAX_IMPORT_ACCEPTED_FORMS) {
    return { ok: false, reason: 'invalid_forms' };
  }
  const tidiedForms = data.acceptedForms.map(tidy);
  if (tidiedForms.some((form) => form === '')) {
    return { ok: false, reason: 'invalid_forms' };
  }
  const acceptedForms = acceptedFormsWith(lemma, tidiedForms);
  if (
    formProblems(lemma, acceptedForms).length > 0 ||
    acceptedForms.some((form) => form.length > SPELL_ANSWER_MAX_LENGTH)
  ) {
    return { ok: false, reason: 'invalid_forms' };
  }

  const examplesOutcome = prepareExamples(data.examples, acceptedForms);
  if (!examplesOutcome.ok) {
    return examplesOutcome;
  }

  const translationOutcome = prepareTranslation(
    pos,
    meaningZh,
    data.distractors,
    options.skipModes,
    options.random ?? defaultTranslationRandom,
  );
  if (!translationOutcome.ok) {
    return translationOutcome;
  }

  const key = lemmaKey(lemma);
  return {
    ok: true,
    card: {
      lemma,
      lemmaKey: key,
      pos,
      meaningZh,
      acceptedForms,
      examples: examplesOutcome.examples,
      translationSet: translationOutcome.translationSet,
      dedupKey: cardDedupKey(key, pos, meaningZh),
    },
  };
}
