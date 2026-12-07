// Shared command-line parsing, safe output formatting, safe error reporting, and Neon target
// helpers for local operator CLIs (`task import-articles`, `task import-vocabulary`, and
// `task pregenerate-vocabulary-audio`).
// None of these helpers ever echo secrets, connection strings, emails, or raw imported text.
import { readFileSync } from 'node:fs';
import {
  connectionStringArgs,
  neonTarget,
  parseNeonTargets,
  readConnectionString,
  requireTargetStorage,
  type NeonTarget,
  type NeonTargets,
} from './neon-targets.ts';
import { pnpmSecretOutput } from './node-tools.ts';

export type ImportSummaryCounts = {
  dryRun: boolean;
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedInvalid: number;
  failed: number;
};

export type SafeImportErrorOptions = {
  /** Human-readable command label used in fallback messages (for example, `'import command'`). */
  commandName: string;
  /** Safe message shown when PostgreSQL reports SQLSTATE 42P01 (undefined table). */
  missingTableMessage: string;
  /** Returns true when `error` is a trusted error whose `.message` is already safe to display. */
  isSafeError?: (error: unknown) => boolean;
};

/**
 * Parses `--dry-run` plus `--flag value` / `--flag=value` options for a local import CLI.
 * Rejects duplicate flags, missing or blank values, unknown options, and stray positional arguments
 * using `createError`.
 */
export function parseImportFlags<Flag extends string>(
  argv: readonly string[],
  allowedValueFlags: ReadonlySet<Flag>,
  createError: (message: string) => Error,
): { values: Partial<Record<Flag, string>>; dryRun: boolean } {
  const values: Partial<Record<Flag, string>> = {};
  let dryRun = false;

  for (let index = 0; index < argv.length;) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      if (dryRun) {
        throw createError('Give --dry-run only once.');
      }
      dryRun = true;
      index += 1;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = (eqIndex === -1 ? arg : arg.slice(0, eqIndex)) as Flag;
    if (allowedValueFlags.has(flag)) {
      if (values[flag] !== undefined) {
        throw createError(`Give ${flag} only once.`);
      }
      let value: string;
      if (eqIndex !== -1) {
        value = arg.slice(eqIndex + 1);
        index += 1;
      } else {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('-')) {
          throw createError(`${flag} requires a value.`);
        }
        value = next;
        index += 2;
      }
      if (value.trim().length === 0) {
        throw createError(`${flag} requires a non-empty value.`);
      }
      values[flag] = value;
      continue;
    }

    if (arg.startsWith('-')) {
      throw createError(`Unknown option ${JSON.stringify(arg)}.`);
    }
    throw createError(`Unexpected argument ${JSON.stringify(arg)}.`);
  }

  return { values, dryRun };
}

/** Rejects a filesystem path flag containing a NUL byte using `createError`. */
export function validatePathFlag(
  value: string,
  optionName: string,
  createError: (message: string) => Error,
): string {
  if (value.includes('\0')) {
    throw createError(`${optionName} must not contain a NUL character.`);
  }
  return value;
}

/**
 * Validates that `--target` names a configured Neon target (and, when `requireStorage` is true,
 * that the target defines object storage configuration), wrapping errors with `createError`.
 */
export function validateTargetFlag(
  targetName: string | undefined,
  targets: NeonTargets,
  createError: (message: string) => Error,
  options: { requireStorage?: boolean } = {},
): string {
  if (!targetName) {
    throw createError('Name the deployment target with --target <target>.');
  }
  try {
    const target = neonTarget(targets, targetName);
    if (options.requireStorage) {
      requireTargetStorage(target, targetName);
    }
  } catch (error) {
    throw createError(error instanceof Error ? error.message : 'Invalid target.');
  }
  return targetName;
}

const SAFE_REASON_CODE = /^[a-z0-9_]+$/;

/** Removes all Unicode control characters (including ANSI escape bytes and newlines) from a label. */
export function stripControlChars(text: string): string {
  return text.replace(/\p{Cc}/gu, '');
}

/** Returns `reason` only when it is a fixed snake_case code; otherwise returns `fallback`. */
export function sanitizeReasonCode(reason: string | undefined, fallback: string): string {
  return reason && SAFE_REASON_CODE.test(reason) ? reason : fallback;
}

/** Formats the final count summary line of a local import run. */
export function formatImportSummary(summary: ImportSummaryCounts): string {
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

/** Walks a finite cycle-safe `cause` chain and returns the first valid PostgreSQL SQLSTATE code. */
export function extractPostgresSqlState(error: unknown): string | undefined {
  for (const candidate of errorCauseChain(error)) {
    const code = stringProperty(candidate, 'code');
    if (stringProperty(candidate, 'name') === 'PostgresError' && SQL_STATE.test(code)) {
      return code;
    }
  }
  return undefined;
}

function classifyImportError(
  candidate: unknown,
  options: SafeImportErrorOptions,
): string | undefined {
  const code = stringProperty(candidate, 'code');
  if (stringProperty(candidate, 'name') === 'PostgresError' && SQL_STATE.test(code)) {
    if (code === '42P01') {
      return options.missingTableMessage;
    }
    if (code === '42703') {
      return 'The database schema is missing an expected column; run the migrations first.';
    }
    return `The database rejected the ${options.commandName} (SQLSTATE ${code}).`;
  }
  if (code === 'ENOENT') {
    return 'The input path does not exist.';
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return 'The input path cannot be read (permission denied).';
  }
  if (ERROR_CODE.test(code)) {
    return `The ${options.commandName} could not complete (${code}).`;
  }
  return undefined;
}

/**
 * Produces a safe error message for a local import CLI without echoing arbitrary driver, SDK, or
 * filesystem messages that could contain credentials, emails, SQL parameters, or imported text.
 */
export function describeSafeImportError(error: unknown, options: SafeImportErrorOptions): string {
  if (options.isSafeError?.(error) && error instanceof Error) {
    return error.message;
  }
  for (const candidate of errorCauseChain(error)) {
    const described = classifyImportError(candidate, options);
    if (described !== undefined) {
      return described;
    }
  }
  return `The ${options.commandName} failed.`;
}

/** Reads and parses `scripts/neon-targets.json`, wrapping failures with `createError`. */
export function readNeonTargetsFile(
  configFile: string,
  createError: (message: string) => Error,
): NeonTargets {
  try {
    return parseNeonTargets(readFileSync(configFile, 'utf8'));
  } catch (error) {
    throw createError(
      error instanceof Error ? error.message : 'scripts/neon-targets.json could not be read.',
    );
  }
}

/**
 * Fetches a target's PostgreSQL connection string from `neonctl` stdout into process memory only.
 * Any failure is converted through `createError` without echoing CLI output or credentials.
 */
export async function fetchNeonDatabaseUrl(
  neonCliVersion: string | undefined,
  target: NeonTarget,
  targetName: string,
  createError: (message: string) => Error,
): Promise<string> {
  let args: string[];
  try {
    args = connectionStringArgs(neonCliVersion, target);
  } catch (error) {
    throw createError(error instanceof Error ? error.message : 'NEON_CLI_VERSION is invalid.');
  }
  try {
    return readConnectionString(await pnpmSecretOutput(args));
  } catch {
    throw createError(
      `The Neon CLI gave no connection string for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth) and that scripts/neon-targets.json names the right project, branch and database.`,
    );
  }
}
