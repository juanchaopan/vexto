// Command-line parsing, safe progress formatting, and safe error reporting for
// `task pregenerate-vocabulary-audio` (.docs/design/interfaces.md, 本机词卡读音预生成命令).
// None of the formatting or error functions ever echo secrets, connection strings, member emails,
// lemmas, or example text.
import {
  describeSafeImportError,
  parseImportFlags,
  sanitizeReasonCode,
} from './local-import-cli.ts';
import { neonTarget, requireTargetStorage, type NeonTargets } from './neon-targets.ts';
import type {
  VocabularyAudioPregenItemEvent,
  VocabularyAudioPregenScan,
  VocabularyAudioPregenSummary,
} from './vocabulary-audio-pregen.ts';

export const pregenerateVocabularyAudioUsage =
  'Usage: task pregenerate-vocabulary-audio -- --target <target> [--dry-run] [--lame <path>]';

export type PregenerateVocabularyAudioCommand = {
  target: string;
  dryRun: boolean;
  lameBin?: string;
};

/** A failure whose message is safe to print: it holds no secrets, emails, lemmas, or examples. */
export class VocabularyAudioPregenCommandError extends Error {}

type ValueOptionName = '--target' | '--lame';

const VALUE_OPTIONS = new Set<ValueOptionName>(['--target', '--lame']);

function validateLamePath(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value.includes('\0')) {
    throw new VocabularyAudioPregenCommandError('--lame must not contain a NUL character.');
  }
  return value;
}

function validateTarget(targetName: string | undefined, targets: NeonTargets, dryRun: boolean) {
  if (!targetName) {
    throw new VocabularyAudioPregenCommandError(
      'Name the deployment target with --target <target>.',
    );
  }
  try {
    const target = neonTarget(targets, targetName);
    if (!dryRun) {
      requireTargetStorage(target, targetName);
    }
  } catch (error) {
    throw new VocabularyAudioPregenCommandError(
      error instanceof Error ? error.message : 'Invalid target.',
    );
  }
  return targetName;
}

/** Parses and validates the CLI arguments of `task pregenerate-vocabulary-audio`. */
export function parsePregenerateVocabularyAudioArgs(
  argv: readonly string[],
  targets: NeonTargets,
): PregenerateVocabularyAudioCommand {
  const { values, dryRun } = parseImportFlags(
    argv,
    VALUE_OPTIONS,
    (message) => new VocabularyAudioPregenCommandError(message),
  );
  const target = validateTarget(values['--target'], targets, dryRun);
  const lameBin = validateLamePath(values['--lame']);
  return { target, dryRun, ...(lameBin ? { lameBin } : {}) };
}

/** Formats the candidate scan count line without revealing any vocabulary text. */
export function formatPregenScanLine(scan: VocabularyAudioPregenScan): string {
  return (
    `Scanned vocabulary audio candidates: total=${scan.total} missing=${scan.missing} ` +
    `skipped_ready=${scan.skippedReady} skipped_invalid=${scan.skippedInvalid}`
  );
}

/** Formats one progress line for a pre-generated, skipped, or failed audio item. */
export function formatPregenItemLine(event: VocabularyAudioPregenItemEvent): string {
  const head = `[${event.index}/${event.total}] audio #${event.index} ->`;
  if (event.status === 'synthesized') {
    return `${head} synthesized (${(event.durationMs / 1000).toFixed(1)}s audio)`;
  }
  if (event.status === 'skipped_ready') {
    return `${head} skipped (already ready)`;
  }
  return `${head} failed (${sanitizeReasonCode(event.reason, 'synthesis_error')})`;
}

/** Formats the final count summary line of a vocabulary audio pre-generation run. */
export function formatPregenSummary(summary: VocabularyAudioPregenSummary): string {
  return (
    `Summary: total=${summary.total} synthesized=${summary.synthesized} missing=${summary.missing} ` +
    `skipped_ready=${summary.skippedReady} skipped_invalid=${summary.skippedInvalid} ` +
    `failed=${summary.failed}`
  );
}

/**
 * Produces a safe error message for the CLI without repeating raw driver, SDK, or SQL text that
 * could hold database passwords, S3 keys, member emails, lemmas, or example sentences.
 */
export function describePregenError(error: unknown): string {
  return describeSafeImportError(error, {
    commandName: 'vocabulary audio pre-generation command',
    missingTableMessage:
      'The vocabulary or audio tables do not exist in this database; run the migrations first.',
    isSafeError: (candidate) => candidate instanceof VocabularyAudioPregenCommandError,
  });
}
