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
import { createSpeechSynthesizer, importLocalArticles } from '../src/features/collection/index.ts';
import { sharedConfig } from '../src/lib/config/shared-config.ts';
import { speechConfig } from '../src/lib/config/speech-config.ts';
import { createDatabase } from '../src/lib/db/client.ts';
import {
  describeImportError,
  formatImportItemLine,
  formatImportSummary,
  importArticlesUsage,
  ImportCommandError,
  parseImportArticlesArgs,
  type ImportArticlesCommand,
} from './lib/import-articles-cli.ts';
import { readNeonTargetsFile } from './lib/local-import-cli.ts';
import { prepareLocalSpeechRuntime, type LocalSpeechRuntime } from './lib/local-speech-setup.ts';
import { neonTarget, type NeonTargets } from './lib/neon-targets.ts';
import { repoRoot } from './lib/node-tools.ts';

const targetsConfigFile = path.join(repoRoot, 'scripts', 'neon-targets.json');
const createImportError = (message: string) => new ImportCommandError(message);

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

const target = neonTarget(targets, command.target);

let runtime: LocalSpeechRuntime<ReturnType<typeof createSpeechSynthesizer>>;
try {
  runtime = await prepareLocalSpeechRuntime({
    target,
    targetName: command.target,
    neonCliVersion: process.env.NEON_CLI_VERSION,
    dryRun: command.dryRun,
    lameBin: command.lameBin,
    config: speechConfig,
    createError: createImportError,
    createSynthesizer: ({ engine, encoder, storage, config }) =>
      createSpeechSynthesizer({ engine, encoder, storage, config }),
  });
} catch (error) {
  console.error(describeImportError(error));
  process.exit(1);
}

const { database, client } = createDatabase(runtime.connectionString, {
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
    storage: runtime.storage,
    synthesizer: runtime.loadSynthesizer,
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
