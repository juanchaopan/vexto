// Command-line parsing, safe progress formatting and safe error reporting for
// `task import-vocabulary` (.docs/design/interfaces.md, 本机导入词卡命令 task import-vocabulary).
// None of the formatting or error helpers ever echo secrets, connection strings, emails or card text.
import { z } from 'zod';
import {
  REVIEW_MODES,
  type ReviewMode,
} from '../../src/features/vocabulary/domain/review-progress.ts';
import {
  describeSafeImportError,
  formatImportSummary,
  parseImportFlags,
  sanitizeReasonCode,
  stripControlChars,
} from './local-import-cli.ts';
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
  const { values: options, dryRun } = parseImportFlags(
    argv,
    OPTION_FLAGS,
    (message) => new VocabularyImportCommandError(message),
  );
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
  const head = `[${event.index}/${event.total}] ${stripControlChars(event.label)} ->`;
  if (event.status === 'imported') {
    const action = dryRun ? 'would import' : 'imported';
    return `${head} ${action}${formatImportedDetail(event)}`;
  }
  if (event.status === 'skipped_duplicate') {
    return `${head} skipped (duplicate card)`;
  }
  if (event.status === 'skipped_invalid') {
    return `${head} skipped (invalid: ${sanitizeReasonCode(event.reason, 'invalid')})`;
  }
  return `${head} failed (${sanitizeReasonCode(event.reason, 'db_error')})`;
}

/** Formats the final summary line of a vocabulary import run. */
export function formatVocabularyImportSummary(summary: LocalVocabularyImportSummary): string {
  return formatImportSummary(summary);
}

/**
 * Produces a safe error message for the CLI without repeating arbitrary error text that could
 * contain database credentials, card text, or member emails.
 */
export function describeVocabularyImportError(error: unknown): string {
  return describeSafeImportError(error, {
    commandName: 'vocabulary import command',
    missingTableMessage:
      'A required table does not exist in this database; run the migrations first.',
    isSafeError: (candidate) =>
      candidate instanceof VocabularyImportCommandError ||
      candidate instanceof VocabularyImportError,
  });
}
