// Command-line parsing, safe progress formatting and safe error reporting for
// `task import-vocabulary` (.docs/design/interfaces.md, 本机导入词卡命令 task import-vocabulary).
// None of the formatting or error helpers ever echo secrets, connection strings, emails or card text.
import { z } from 'zod';
import {
  REVIEW_MODES,
  type ReviewMode,
} from '../../src/features/vocabulary/domain/review-progress.ts';
import { neonTarget, type NeonTargets } from './neon-targets.ts';
import {
  VocabularyImportError,
  type LocalVocabularyImportItemResult,
  type LocalVocabularyImportSummary,
} from './vocabulary-import.ts';

export const importVocabularyUsage =
  'Usage: task import-vocabulary -- --input <path> --target <target> --email <email> ' +
  '[--skip-modes <modes>] [--dry-run]';

export type ImportVocabularyCommand = {
  inputPath: string;
  target: string;
  email: string;
  skipModes: ReviewMode[];
  dryRun: boolean;
};

/** A failure whose message is safe to print: it holds no secrets, emails or card text. */
export class VocabularyImportCommandError extends Error {}

type OptionFlag = '--input' | '--target' | '--email' | '--skip-modes';

const OPTION_FLAGS = new Set<OptionFlag>(['--input', '--target', '--email', '--skip-modes']);
const REVIEW_MODE_SET = new Set<string>(REVIEW_MODES);
const emailSchema = z.email();

function parseFlagList(argv: readonly string[]): {
  options: Partial<Record<OptionFlag, string>>;
  dryRun: boolean;
} {
  const options: Partial<Record<OptionFlag, string>> = {};
  let dryRun = false;

  for (let i = 0; i < argv.length;) {
    const token = argv[i];
    if (token === '--dry-run') {
      if (dryRun) {
        throw new VocabularyImportCommandError('Give --dry-run only once.');
      }
      dryRun = true;
      i += 1;
      continue;
    }

    const eqPos = token.indexOf('=');
    const flagName = (eqPos === -1 ? token : token.slice(0, eqPos)) as OptionFlag;
    if (OPTION_FLAGS.has(flagName)) {
      if (options[flagName] !== undefined) {
        throw new VocabularyImportCommandError(`Give ${flagName} only once.`);
      }
      let value: string;
      if (eqPos !== -1) {
        value = token.slice(eqPos + 1);
        i += 1;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new VocabularyImportCommandError(`${flagName} requires a value.`);
        }
        value = next;
        i += 2;
      }
      if (value.trim().length === 0) {
        throw new VocabularyImportCommandError(`${flagName} requires a non-empty value.`);
      }
      options[flagName] = value;
      continue;
    }

    if (token.startsWith('-')) {
      throw new VocabularyImportCommandError(`Unknown option ${JSON.stringify(token)}.`);
    }
    throw new VocabularyImportCommandError(`Unexpected argument ${JSON.stringify(token)}.`);
  }

  return { options, dryRun };
}

function parseEmailOption(raw: string | undefined): string {
  if (!raw) {
    throw new VocabularyImportCommandError('Name the target member with --email <email>.');
  }
  const normalized = raw.trim().toLowerCase();
  if (!emailSchema.safeParse(normalized).success) {
    throw new VocabularyImportCommandError('The --email value is not a valid email address.');
  }
  return normalized;
}

function parseSkipModesOption(raw: string | undefined): ReviewMode[] {
  if (raw === undefined) {
    return [];
  }
  const selected = new Set<ReviewMode>();
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '') {
      throw new VocabularyImportCommandError('--skip-modes must not contain an empty mode name.');
    }
    if (!REVIEW_MODE_SET.has(token)) {
      throw new VocabularyImportCommandError(
        `Unknown review mode ${JSON.stringify(token)}; valid modes are ${REVIEW_MODES.join(', ')}.`,
      );
    }
    const mode = token as ReviewMode;
    if (selected.has(mode)) {
      throw new VocabularyImportCommandError(
        `Duplicate review mode ${JSON.stringify(mode)} in --skip-modes.`,
      );
    }
    selected.add(mode);
  }
  if (selected.size === REVIEW_MODES.length) {
    throw new VocabularyImportCommandError(
      'Cannot skip all review modes; at least one mode must remain active.',
    );
  }
  return REVIEW_MODES.filter((mode) => selected.has(mode));
}

function resolveTargetOption(targetName: string | undefined, targets: NeonTargets): string {
  if (!targetName) {
    throw new VocabularyImportCommandError('Name the deployment target with --target <target>.');
  }
  try {
    neonTarget(targets, targetName);
  } catch (error) {
    throw new VocabularyImportCommandError(
      error instanceof Error ? error.message : 'Invalid target.',
    );
  }
  return targetName;
}

/** Parses and validates the CLI arguments of `task import-vocabulary`. */
export function parseImportVocabularyArgs(
  argv: readonly string[],
  targets: NeonTargets,
): ImportVocabularyCommand {
  const { options, dryRun } = parseFlagList(argv);
  const inputPath = options['--input'];
  if (!inputPath) {
    throw new VocabularyImportCommandError(
      'Name the local .json file or directory with --input <path>.',
    );
  }
  if (inputPath.includes('\0')) {
    throw new VocabularyImportCommandError('--input must not contain a NUL character.');
  }
  const target = resolveTargetOption(options['--target'], targets);
  const email = parseEmailOption(options['--email']);
  const skipModes = parseSkipModesOption(options['--skip-modes']);
  return { inputPath, target, email, skipModes, dryRun };
}

const SAFE_CODE = /^[a-z0-9_]+$/;

function cleanLabel(label: string): string {
  return label.replace(/\p{Cc}/gu, '');
}

function cleanReason(reason: string | undefined, fallback: string): string {
  return reason && SAFE_CODE.test(reason) ? reason : fallback;
}

function formatImportedDetail(event: LocalVocabularyImportItemResult): string {
  const parts: string[] = [];
  if (event.exampleCount !== undefined) {
    parts.push(`${event.exampleCount} ${event.exampleCount === 1 ? 'example' : 'examples'}`);
  }
  const safeSkipped = (event.skippedModes ?? []).filter((mode) => REVIEW_MODE_SET.has(mode));
  if (safeSkipped.length > 0) {
    parts.push(`skipped modes: ${safeSkipped.join(', ')}`);
  }
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** Formats one progress line for a vocabulary import item without leaking card text, emails or secrets. */
export function formatVocabularyImportItemLine(
  event: LocalVocabularyImportItemResult,
  dryRun = false,
): string {
  const head = `[${event.index}/${event.total}] ${cleanLabel(event.label)} ->`;
  if (event.status === 'imported') {
    const action = dryRun ? 'would import' : 'imported';
    return `${head} ${action}${formatImportedDetail(event)}`;
  }
  if (event.status === 'skipped_duplicate') {
    return `${head} skipped (duplicate card)`;
  }
  if (event.status === 'skipped_invalid') {
    return `${head} skipped (invalid: ${cleanReason(event.reason, 'invalid')})`;
  }
  return `${head} failed (${cleanReason(event.reason, 'db_error')})`;
}

/** Formats the final summary line of a vocabulary import run. */
export function formatVocabularyImportSummary(summary: LocalVocabularyImportSummary): string {
  const label = summary.dryRun ? 'Summary (dry-run):' : 'Summary:';
  return (
    `${label} total=${summary.total} imported=${summary.imported} ` +
    `skipped_duplicate=${summary.skippedDuplicate} skipped_invalid=${summary.skippedInvalid} ` +
    `failed=${summary.failed}`
  );
}

const PG_SQLSTATE = /^[0-9A-Z]{5}$/;
const DRIVER_CODE = /^[A-Z][A-Z0-9_]+$/;
const CAUSE_LIMIT = 4;

function readStringField(obj: unknown, field: 'name' | 'code'): string {
  if (typeof obj !== 'object' || obj === null || !(field in obj)) {
    return '';
  }
  const value: unknown = (obj as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : '';
}

function describeSingleError(candidate: unknown): string | undefined {
  const code = readStringField(candidate, 'code');
  if (readStringField(candidate, 'name') === 'PostgresError' && PG_SQLSTATE.test(code)) {
    if (code === '42P01') {
      return 'A required table does not exist in this database; run the migrations first.';
    }
    if (code === '42703') {
      return 'The database schema is missing an expected column; run the migrations first.';
    }
    return `The database rejected the vocabulary import command (SQLSTATE ${code}).`;
  }
  if (code === 'ENOENT') {
    return 'The input path does not exist.';
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return 'The input path cannot be read (permission denied).';
  }
  if (DRIVER_CODE.test(code)) {
    return `The vocabulary import command could not complete (${code}).`;
  }
  return undefined;
}

/**
 * Produces a safe error message for the CLI without repeating arbitrary error text that could
 * contain database credentials, card text, or member emails.
 */
export function describeVocabularyImportError(error: unknown): string {
  if (error instanceof VocabularyImportCommandError || error instanceof VocabularyImportError) {
    return error.message;
  }
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth <= CAUSE_LIMIT && current !== null && current !== undefined;
    depth += 1
  ) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    const described = describeSingleError(current);
    if (described !== undefined) {
      return described;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return 'The vocabulary import command failed.';
}
