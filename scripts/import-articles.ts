// Imports local .json, .md and .txt articles into a target environment's database and object
// storage with offline speech synthesis (.docs/design/interfaces.md, task import-articles).
// Usage:
//   node scripts/import-articles.ts --input <path> --target <target> --source <source>
//     [--category <category>] [--dry-run] [--lame <path>]
//
// Reads NEON_CLI_VERSION from the environment and target settings from scripts/neon-targets.json.
// Both the PostgreSQL connection string and the branch object storage S3 credentials come from
// `neonctl` stdout into process memory only: they are never printed, written to disk, placed in
// environment variables, or passed on any command line.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
  createSpeechSynthesizer,
  importLocalArticles,
  type ArticleSynthesizerLoader,
} from '../src/features/collection/index.ts';
import {
  loadSpeechEngine,
  resolveLocalMp3Encoder,
  type ResolvedMp3Encoder,
} from '../src/features/speech/index.ts';
import { sharedConfig } from '../src/lib/config/shared-config.ts';
import { speechConfig } from '../src/lib/config/speech-config.ts';
import { createObjectStorage, type ObjectStorage } from '../src/lib/storage/object-storage.ts';
import {
  describeImportError,
  formatImportItemLine,
  formatImportSummary,
  importArticlesUsage,
  ImportCommandError,
  parseImportArticlesArgs,
  type ImportArticlesCommand,
} from './lib/import-articles-cli.ts';
import {
  connectionStringArgs,
  neonTarget,
  parseNeonTargets,
  parseStorageCredentials,
  parseStorageTokenId,
  readConnectionString,
  requireTargetStorage,
  storageCredentialRevealArgs,
  storageCredentialsListArgs,
  type NeonTarget,
  type NeonTargets,
} from './lib/neon-targets.ts';
import { pnpmSecretOutput, repoRoot } from './lib/node-tools.ts';
import {
  localModelDir,
  matchesChecksum,
  readSpeechModel,
  type SpeechModel,
} from './lib/speech-model.ts';

const targetsConfigFile = path.join(repoRoot, 'scripts', 'neon-targets.json');

type VerifiedSpeechSetup = {
  model: SpeechModel;
  modelDir: string;
  encoder: ResolvedMp3Encoder;
};

const dryRunStorage: ObjectStorage = {
  putObject: async () => {
    throw new ImportCommandError('Storage must not be called in --dry-run mode.');
  },
  deleteObject: async () => {
    throw new ImportCommandError('Storage must not be called in --dry-run mode.');
  },
};

const dryRunSynthesizer: ArticleSynthesizerLoader = async () => {
  throw new ImportCommandError('Synthesizer must not be called in --dry-run mode.');
};

async function verifyLocalSpeechSetup(
  command: ImportArticlesCommand,
): Promise<VerifiedSpeechSetup> {
  const model = readSpeechModel();
  const modelDir = localModelDir(model);
  for (const file of model.files) {
    if (!(await matchesChecksum(path.join(modelDir, file.path), file))) {
      throw new ImportCommandError(
        `${file.path} is missing or does not match config/speech-model.json; run \`task model-download\`.`,
      );
    }
  }
  try {
    const encoder = resolveLocalMp3Encoder(speechConfig, { lameBin: command.lameBin });
    return { model, modelDir, encoder };
  } catch (error) {
    throw new ImportCommandError(
      error instanceof Error ? error.message : 'No MP3 encoder is available.',
    );
  }
}

async function fetchDatabaseUrl(
  neonCliVersion: string | undefined,
  target: NeonTarget,
  targetName: string,
): Promise<string> {
  let args: string[];
  try {
    args = connectionStringArgs(neonCliVersion, target);
  } catch (error) {
    throw new ImportCommandError(
      error instanceof Error ? error.message : 'NEON_CLI_VERSION is invalid.',
    );
  }
  try {
    return readConnectionString(await pnpmSecretOutput(args));
  } catch {
    throw new ImportCommandError(
      `The Neon CLI gave no connection string for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth) and that scripts/neon-targets.json names the right project, branch and database.`,
    );
  }
}

async function fetchStorageClient(
  neonCliVersion: string | undefined,
  target: NeonTarget,
  targetName: string,
): Promise<ObjectStorage> {
  const storageTarget = requireTargetStorage(target, targetName);
  const listArgs = storageCredentialsListArgs(neonCliVersion, target);
  let listStdout: string;
  try {
    listStdout = await pnpmSecretOutput(listArgs);
  } catch {
    throw new ImportCommandError(
      `The Neon CLI could not list storage credentials for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth).`,
    );
  }
  let tokenId: string;
  try {
    tokenId = parseStorageTokenId(listStdout, storageTarget.credentialName);
  } catch (error) {
    throw new ImportCommandError(
      error instanceof Error ? error.message : 'Failed to parse storage credentials list.',
    );
  }
  const revealArgs = storageCredentialRevealArgs(neonCliVersion, target, tokenId);
  try {
    const settings = parseStorageCredentials(await pnpmSecretOutput(revealArgs), storageTarget);
    return createObjectStorage(settings);
  } catch {
    throw new ImportCommandError(
      `The Neon CLI could not reveal storage credentials for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth).`,
    );
  }
}

function loadCommandAndTargets(): { command: ImportArticlesCommand; targets: NeonTargets } {
  let targets: NeonTargets;
  try {
    targets = parseNeonTargets(readFileSync(targetsConfigFile, 'utf8'));
  } catch (error) {
    throw new ImportCommandError(
      error instanceof Error ? error.message : 'scripts/neon-targets.json could not be read.',
    );
  }
  const command = parseImportArticlesArgs(process.argv.slice(2), sharedConfig, targets);
  return { command, targets };
}

let command: ImportArticlesCommand;
let targets: NeonTargets;
try {
  ({ command, targets } = loadCommandAndTargets());
} catch (error) {
  console.error(describeImportError(error));
  console.error(importArticlesUsage);
  process.exit(1);
}

const neonCliVersion = process.env.NEON_CLI_VERSION;
const target = neonTarget(targets, command.target);

let speechSetup: VerifiedSpeechSetup | undefined;
let connectionString: string;
let storage: ObjectStorage;

try {
  if (!command.dryRun) {
    speechSetup = await verifyLocalSpeechSetup(command);
  }
  connectionString = await fetchDatabaseUrl(neonCliVersion, target, command.target);
  if (command.dryRun) {
    storage = dryRunStorage;
    console.log(`Resolved target ${command.target} via Neon CLI (database, dry-run).`);
  } else {
    storage = await fetchStorageClient(neonCliVersion, target, command.target);
    console.log(`Resolved target ${command.target} via Neon CLI (database + storage).`);
    console.log(`MP3 encoder: ${speechSetup!.encoder.description}.`);
  }
} catch (error) {
  console.error(describeImportError(error));
  process.exit(1);
}

const synthesizer: ArticleSynthesizerLoader = command.dryRun
  ? dryRunSynthesizer
  : async () => {
      const setup = speechSetup!;
      const engine = await loadSpeechEngine(speechConfig, setup.modelDir);
      console.log(
        `Loaded ${setup.model.name} model from ${path.relative(repoRoot, setup.modelDir)}.`,
      );
      return createSpeechSynthesizer({
        engine,
        encoder: setup.encoder.encoder,
        storage,
        config: speechConfig,
      });
    };

const sql = postgres(connectionString, {
  max: 1,
  prepare: false,
  onnotice: () => {},
  connection: { application_name: 'vexto-import-articles' },
});

try {
  const database = drizzle({ client: sql });
  const summary = await importLocalArticles({
    inputPath: command.inputPath,
    feedKey: command.feedKey,
    categoryKey: command.categoryKey,
    dryRun: command.dryRun,
    database,
    storage,
    synthesizer,
    onProgress: (event) => {
      console.log(formatImportItemLine(event, command.dryRun));
    },
  });
  console.log(formatImportSummary(summary));
  process.exitCode = summary.failed > 0 || summary.skippedInvalid > 0 ? 1 : 0;
} catch (error) {
  console.error(describeImportError(error));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => undefined);
}
