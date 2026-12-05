// Command-line parsing, safe progress formatting and safe error reporting for
// `task import-articles` (.docs/design/interfaces.md, 本机导入命令 task import-articles).
// None of the formatting or error functions ever echo secrets, connection strings or raw
// article body text.
import {
  LocalArticleImportError,
  type LocalArticleImportItemResult,
  type LocalArticleImportSummary,
} from '../../src/features/collection/index.ts';
import type { SharedConfig } from '../../src/lib/config/shared-config.ts';
import { neonTarget, requireTargetStorage, type NeonTargets } from './neon-targets.ts';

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

type RawFlags = {
  values: Partial<Record<ValueOptionName, string>>;
  dryRun: boolean;
};

function parseValueFlag(
  argv: readonly string[],
  index: number,
): { name: ValueOptionName; value: string; consumed: number } | undefined {
  const arg = argv[index];
  const eqIndex = arg.indexOf('=');
  const flag = (eqIndex === -1 ? arg : arg.slice(0, eqIndex)) as ValueOptionName;
  if (!VALUE_OPTIONS.has(flag)) {
    return undefined;
  }
  if (eqIndex !== -1) {
    return { name: flag, value: arg.slice(eqIndex + 1), consumed: 1 };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    throw new ImportCommandError(`${flag} requires a value.`);
  }
  return { name: flag, value: next, consumed: 2 };
}

function readRawFlags(argv: readonly string[]): RawFlags {
  const values: Partial<Record<ValueOptionName, string>> = {};
  let dryRun = false;
  let index = 0;

  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      if (dryRun) {
        throw new ImportCommandError('Give --dry-run only once.');
      }
      dryRun = true;
      index += 1;
      continue;
    }
    const parsed = parseValueFlag(argv, index);
    if (parsed) {
      if (values[parsed.name] !== undefined) {
        throw new ImportCommandError(`Give ${parsed.name} only once.`);
      }
      if (parsed.value.trim().length === 0) {
        throw new ImportCommandError(`${parsed.name} requires a non-empty value.`);
      }
      values[parsed.name] = parsed.value;
      index += parsed.consumed;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new ImportCommandError(`Unknown option ${JSON.stringify(arg)}.`);
    }
    throw new ImportCommandError(`Unexpected argument ${JSON.stringify(arg)}.`);
  }

  return { values, dryRun };
}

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
  const { values, dryRun } = readRawFlags(argv);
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

const SAFE_REASON_CODE = /^[a-z0-9_]+$/;

function sanitizeLabel(label: string): string {
  return label.replace(/\p{Cc}/gu, '');
}

function sanitizeReason(reason: string | undefined, fallback: string): string {
  return reason && SAFE_REASON_CODE.test(reason) ? reason : fallback;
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
  const prefix = `[${event.index}/${event.total}] ${sanitizeLabel(event.label)} ->`;
  if (event.status === 'imported') {
    const verb = dryRun ? 'would import' : 'imported';
    return `${prefix} ${verb}${formatImportedStats(event)}`;
  }
  if (event.status === 'skipped_duplicate') {
    return `${prefix} skipped (duplicate body_hash)`;
  }
  if (event.status === 'skipped_invalid') {
    const reason = sanitizeReason(event.reason, 'invalid');
    const detail =
      reason === 'word_count' && event.wordCount !== undefined
        ? `${reason}, ${event.wordCount} words`
        : reason;
    return `${prefix} skipped (invalid: ${detail})`;
  }
  const reason = sanitizeReason(event.reason, 'import_error');
  return `${prefix} failed (${reason})`;
}

/** Formats the final count summary line of an import run. */
export function formatImportSummary(summary: LocalArticleImportSummary): string {
  const heading = summary.dryRun ? 'Summary (dry-run):' : 'Summary:';
  return (
    `${heading} total=${summary.total} imported=${summary.imported} ` +
    `skipped_duplicate=${summary.skippedDuplicate} skipped_invalid=${summary.skippedInvalid} ` +
    `failed=${summary.failed}`
  );
}

const SQL_STATE = /^[0-9A-Z]{5}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]+$/;
const MAX_CAUSE_DEPTH = 4;

function stringProperty(error: unknown, key: 'name' | 'code'): string {
  if (typeof error !== 'object' || error === null || !(key in error)) {
    return '';
  }
  const candidate: unknown = (error as Record<string, unknown>)[key];
  return typeof candidate === 'string' ? candidate : '';
}

function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth <= MAX_CAUSE_DEPTH && current !== undefined && current !== null;
    depth += 1
  ) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    chain.push(current);
    if (typeof current !== 'object' || !('cause' in current)) {
      break;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function classifyError(error: unknown): string | undefined {
  const code = stringProperty(error, 'code');
  if (stringProperty(error, 'name') === 'PostgresError' && SQL_STATE.test(code)) {
    if (code === '42P01') {
      return 'The articles table does not exist in this database; run the migrations first.';
    }
    if (code === '42703') {
      return 'The database schema is missing an expected column; run the migrations first.';
    }
    return `The database rejected the import command (SQLSTATE ${code}).`;
  }
  if (code === 'ENOENT') {
    return 'The input path does not exist.';
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return 'The input path cannot be read (permission denied).';
  }
  if (ERROR_CODE.test(code)) {
    return `The import command could not complete (${code}).`;
  }
  return undefined;
}

/**
 * Produces a safe error message for the CLI without echoing arbitrary driver/SDK messages that
 * may hold database passwords, S3 keys, SQL parameters, or raw article body text. Walks a finite
 * cause chain so wrapped query errors (such as DrizzleQueryError) still classify cleanly.
 */
export function describeImportError(error: unknown): string {
  if (error instanceof ImportCommandError || error instanceof LocalArticleImportError) {
    return error.message;
  }
  for (const candidate of errorCauseChain(error)) {
    const described = classifyError(candidate);
    if (described !== undefined) {
      return described;
    }
  }
  return 'The import command failed.';
}
