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
import path from 'node:path';
import {
  createSpeechSynthesizer,
  importLocalArticles,
  type ArticleSynthesizerLoader,
} from '../src/features/collection/index.ts';
import { sharedConfig } from '../src/lib/config/shared-config.ts';
import { speechConfig } from '../src/lib/config/speech-config.ts';
import { createDatabase } from '../src/lib/db/client.ts';
import type { ObjectStorage } from '../src/lib/storage/object-storage.ts';
import {
  describeImportError,
  formatImportItemLine,
  formatImportSummary,
  importArticlesUsage,
  ImportCommandError,
  parseImportArticlesArgs,
  type ImportArticlesCommand,
} from './lib/import-articles-cli.ts';
import { fetchNeonDatabaseUrl, readNeonTargetsFile } from './lib/local-import-cli.ts';
import {
  fetchNeonStorageClient,
  loadVerifiedSpeechEngine,
  verifyLocalSpeechSetup,
  type VerifiedSpeechSetup,
} from './lib/local-speech-setup.ts';
import { neonTarget, type NeonTargets } from './lib/neon-targets.ts';
import { repoRoot } from './lib/node-tools.ts';

const targetsConfigFile = path.join(repoRoot, 'scripts', 'neon-targets.json');
const createImportError = (message: string) => new ImportCommandError(message);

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

function loadCommandAndTargets(): { command: ImportArticlesCommand; targets: NeonTargets } {
  const targets = readNeonTargetsFile(targetsConfigFile, createImportError);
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
    speechSetup = await verifyLocalSpeechSetup(
      { lameBin: command.lameBin, config: speechConfig },
      createImportError,
    );
  }
  connectionString = await fetchNeonDatabaseUrl(
    neonCliVersion,
    target,
    command.target,
    createImportError,
  );
  if (command.dryRun) {
    storage = dryRunStorage;
    console.log(`Resolved target ${command.target} via Neon CLI (database, dry-run).`);
  } else {
    storage = await fetchNeonStorageClient(
      neonCliVersion,
      target,
      command.target,
      createImportError,
    );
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
      const engine = await loadVerifiedSpeechEngine(setup, createImportError, speechConfig);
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

const { database, client } = createDatabase(connectionString, {
  max: 1,
  applicationName: 'vexto-import-articles',
});

try {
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
  await client.end({ timeout: 5 }).catch(() => undefined);
}
