// Command-line parsing, safe progress formatting and safe error reporting for
// `task import-articles` (.docs/design/interfaces.md, 本机导入命令 task import-articles).
// None of the formatting or error functions ever echo secrets, connection strings or raw
// article body text.
import {
  LocalArticleImportError,
  type LocalArticleImportItemResult,
} from '../../src/features/collection/index.ts';
import type { SharedConfig } from '../../src/lib/config/shared-config.ts';
import {
  describeSafeImportError,
  formatImportSummary,
  parseImportFlags,
  sanitizeReasonCode,
  stripControlChars,
} from './local-import-cli.ts';
import { neonTarget, requireTargetStorage, type NeonTargets } from './neon-targets.ts';

export { formatImportSummary };

export const importArticlesUsage =
  'Usage: task import-articles -- --input <path> --target <target> --source <source> ' +
  '[--category <category>] [--dry-run] [--lame <path>]';

export type ImportArticlesCommand = {
  inputPath: string;
  target: string;
  feedKey: string;
  categoryKey: string;
  dryRun: boolean;
  lameBin?: string;
};

/** A failure whose message is safe to print: it holds no secrets or article body text. */
export class ImportCommandError extends Error {}

type ValueOptionName = '--input' | '--target' | '--source' | '--category' | '--lame';

const VALUE_OPTIONS = new Set<ValueOptionName>([
  '--input',
  '--target',
  '--source',
  '--category',
  '--lame',
]);

function validateSafePath(value: string, optionName: string): string {
  if (value.includes('\0')) {
    throw new ImportCommandError(`${optionName} must not contain a NUL character.`);
  }
  return value;
}

function resolveTarget(targetName: string | undefined, targets: NeonTargets, dryRun: boolean) {
  if (!targetName) {
    throw new ImportCommandError('Name the deployment target with --target <target>.');
  }
  try {
    const target = neonTarget(targets, targetName);
    if (!dryRun) {
      requireTargetStorage(target, targetName);
    }
  } catch (error) {
    throw new ImportCommandError(error instanceof Error ? error.message : 'Invalid target.');
  }
  return targetName;
}

function resolveSourceAndCategory(
  sourceKey: string | undefined,
  categoryKey: string | undefined,
  shared: SharedConfig,
): { feedKey: string; categoryKey: string } {
  if (!sourceKey) {
    throw new ImportCommandError('Name the source key with --source <source>.');
  }
  const feed = shared.feeds.find((entry) => entry.key === sourceKey);
  if (!feed) {
    const known = shared.feeds.map((entry) => entry.key).join(', ');
    throw new ImportCommandError(
      `Unknown source ${JSON.stringify(sourceKey)}; configured sources are ${known}.`,
    );
  }
  const resolvedCategory = categoryKey ?? feed.category;
  if (!shared.categories.some((entry) => entry.key === resolvedCategory)) {
    const known = shared.categories.map((entry) => entry.key).join(', ');
    throw new ImportCommandError(
      `Unknown category ${JSON.stringify(resolvedCategory)}; configured categories are ${known}.`,
    );
  }
  return { feedKey: feed.key, categoryKey: resolvedCategory };
}

/** Parses and validates the CLI arguments of `task import-articles`. */
export function parseImportArticlesArgs(
  argv: readonly string[],
  shared: SharedConfig,
  targets: NeonTargets,
): ImportArticlesCommand {
  const { values, dryRun } = parseImportFlags(
    argv,
    VALUE_OPTIONS,
    (message) => new ImportCommandError(message),
  );
  if (!values['--input']) {
    throw new ImportCommandError('Name the local file or directory with --input <path>.');
  }
  const inputPath = validateSafePath(values['--input'], '--input');
  const lameBin = values['--lame'] ? validateSafePath(values['--lame'], '--lame') : undefined;
  const target = resolveTarget(values['--target'], targets, dryRun);
  const { feedKey, categoryKey } = resolveSourceAndCategory(
    values['--source'],
    values['--category'],
    shared,
  );
  return { inputPath, target, feedKey, categoryKey, dryRun, ...(lameBin ? { lameBin } : {}) };
}

function formatImportedStats(event: LocalArticleImportItemResult): string {
  const parts: string[] = [];
  if (event.wordCount !== undefined) {
    parts.push(`${event.wordCount} words`);
  }
  if (event.sentenceCount !== undefined) {
    parts.push(`${event.sentenceCount} sentences`);
  }
  if (event.durationMs !== undefined) {
    parts.push(`${(event.durationMs / 1000).toFixed(1)}s audio`);
  }
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** Formats one progress line for an imported, skipped, or failed item without body text or secrets. */
export function formatImportItemLine(event: LocalArticleImportItemResult, dryRun = false): string {
  const prefix = `[${event.index}/${event.total}] ${stripControlChars(event.label)} ->`;
  if (event.status === 'imported') {
    const verb = dryRun ? 'would import' : 'imported';
    return `${prefix} ${verb}${formatImportedStats(event)}`;
  }
  if (event.status === 'skipped_duplicate') {
    return `${prefix} skipped (duplicate body_hash)`;
  }
  if (event.status === 'skipped_invalid') {
    const reason = sanitizeReasonCode(event.reason, 'invalid');
    const detail =
      reason === 'word_count' && event.wordCount !== undefined
        ? `${reason}, ${event.wordCount} words`
        : reason;
    return `${prefix} skipped (invalid: ${detail})`;
  }
  const reason = sanitizeReasonCode(event.reason, 'import_error');
  return `${prefix} failed (${reason})`;
}

/**
 * Produces a safe error message for the CLI without echoing arbitrary driver/SDK messages that
 * may hold database passwords, S3 keys, SQL parameters, or raw article body text. Walks a finite
 * cause chain so wrapped query errors (such as DrizzleQueryError) still classify cleanly.
 */
export function describeImportError(error: unknown): string {
  return describeSafeImportError(error, {
    commandName: 'import command',
    missingTableMessage:
      'The articles table does not exist in this database; run the migrations first.',
    isSafeError: (candidate) =>
      candidate instanceof ImportCommandError || candidate instanceof LocalArticleImportError,
  });
}
