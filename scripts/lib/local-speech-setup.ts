// Shared local offline speech verification, engine loading, and Neon S3 object storage setup for
// local operator CLIs (`task import-articles` and `task pregenerate-vocabulary-audio`).
// S3 credentials come from `neonctl` stdout into process memory only: they are never printed,
// written to disk, placed in environment variables, or passed on any command line.
import path from 'node:path';
import {
  loadSpeechEngine,
  resolveLocalMp3Encoder,
  type ResolvedMp3Encoder,
  type SpeechEngine,
} from '../../src/features/speech/index.ts';
import { speechConfig, type SpeechConfig } from '../../src/lib/config/speech-config.ts';
import { createObjectStorage, type ObjectStorage } from '../../src/lib/storage/object-storage.ts';
import {
  parseStorageCredentials,
  parseStorageTokenId,
  requireTargetStorage,
  storageCredentialRevealArgs,
  storageCredentialsListArgs,
  type NeonStorageTarget,
  type NeonTarget,
} from './neon-targets.ts';
import { pnpmSecretOutput } from './node-tools.ts';
import {
  localModelDir,
  matchesChecksum,
  readSpeechModel,
  type SpeechModel,
} from './speech-model.ts';

export type VerifiedSpeechSetup = {
  model: SpeechModel;
  modelDir: string;
  encoder: ResolvedMp3Encoder;
};

function errorCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return '';
  }
  const candidate: unknown = (error as { code: unknown }).code;
  return typeof candidate === 'string' ? candidate : '';
}

/**
 * Classifies a local `.models/` filesystem or model-loading error into a safe CLI message using
 * `createError`, without leaking raw host paths or underlying error strings.
 */
export function modelFileError(
  subject: string,
  error: unknown,
  createError: (message: string) => Error,
): Error {
  const code = errorCodeOf(error);
  if (code === 'EACCES' || code === 'EPERM') {
    return createError(
      `Cannot read ${subject} in .models/ (permission denied); check .models/ file permissions.`,
    );
  }
  if (code === 'ENOENT') {
    return createError(`Missing ${subject} in .models/; run \`task model-download\`.`);
  }
  return createError(
    `Could not read ${subject} from .models/; check .models/ permissions or run \`task model-download\`.`,
  );
}

/**
 * Verifies that a local MP3 encoder is available and that every pinned speech model file under
 * `.models/` exists and matches its SHA-256 checksum in `config/speech-model.json`.
 */
export async function verifyLocalSpeechSetup(
  options: { lameBin?: string; config?: SpeechConfig },
  createError: (message: string) => Error,
): Promise<VerifiedSpeechSetup> {
  const config = options.config ?? speechConfig;
  let encoder: ResolvedMp3Encoder;
  try {
    encoder = resolveLocalMp3Encoder(config, { lameBin: options.lameBin });
  } catch (error) {
    throw createError(error instanceof Error ? error.message : 'No MP3 encoder is available.');
  }
  const model = readSpeechModel();
  const modelDir = localModelDir(model);
  for (const file of model.files) {
    let matched: boolean;
    try {
      matched = await matchesChecksum(path.join(modelDir, file.path), file);
    } catch (error) {
      throw modelFileError(file.path, error, createError);
    }
    if (!matched) {
      throw createError(
        `${file.path} is missing or does not match config/speech-model.json; run \`task model-download\`.`,
      );
    }
  }
  return { model, modelDir, encoder };
}

/** Loads the ONNX speech engine from a previously verified local model directory. */
export async function loadVerifiedSpeechEngine(
  setup: VerifiedSpeechSetup,
  createError: (message: string) => Error,
  config: SpeechConfig = speechConfig,
): Promise<SpeechEngine> {
  try {
    return await loadSpeechEngine(config, setup.modelDir);
  } catch (error) {
    throw modelFileError(`speech model ${setup.model.name}`, error, createError);
  }
}

/**
 * Fetches a target branch's Neon S3 storage credentials via `neonctl` stdout into memory only and
 * builds an `ObjectStorage` client. Any failure is converted through `createError` without echoing
 * CLI output or secret values.
 */
export async function fetchNeonStorageClient(
  neonCliVersion: string | undefined,
  target: NeonTarget,
  targetName: string,
  createError: (message: string) => Error,
): Promise<ObjectStorage> {
  let storageTarget: NeonStorageTarget;
  let listArgs: string[];
  try {
    storageTarget = requireTargetStorage(target, targetName);
    listArgs = storageCredentialsListArgs(neonCliVersion, target);
  } catch (error) {
    throw createError(
      error instanceof Error ? error.message : 'Neon storage target configuration is invalid.',
    );
  }
  let listStdout: string;
  try {
    listStdout = await pnpmSecretOutput(listArgs);
  } catch {
    throw createError(
      `The Neon CLI could not list storage credentials for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth).`,
    );
  }
  let revealArgs: string[];
  try {
    const tokenId = parseStorageTokenId(listStdout, storageTarget.credentialName);
    revealArgs = storageCredentialRevealArgs(neonCliVersion, target, tokenId);
  } catch (error) {
    throw createError(
      error instanceof Error ? error.message : 'Failed to parse storage credentials list.',
    );
  }
  try {
    const settings = parseStorageCredentials(await pnpmSecretOutput(revealArgs), storageTarget);
    return createObjectStorage(settings);
  } catch {
    throw createError(
      `The Neon CLI could not reveal storage credentials for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth).`,
    );
  }
}
