// Pre-generates missing vocabulary card word and example audio offline for all members in a target
// environment's database and object storage (.docs/design/interfaces.md,
// task pregenerate-vocabulary-audio).
// Usage:
//   node scripts/pregenerate-vocabulary-audio.ts --target <target> [--dry-run] [--lame <path>]
//
// Reads NEON_CLI_VERSION from the environment and target settings from scripts/neon-targets.json.
// Both the PostgreSQL connection string and the branch object storage S3 credentials come from
// `neonctl` stdout into process memory only: they are never printed, written to disk, placed in
// environment variables, or passed on any command line.
import path from 'node:path';
import { speechConfig } from '../src/lib/config/speech-config.ts';
import { createDatabase } from '../src/lib/db/client.ts';
import type { ObjectStorage } from '../src/lib/storage/object-storage.ts';
import { fetchNeonDatabaseUrl, readNeonTargetsFile } from './lib/local-import-cli.ts';
import {
  fetchNeonStorageClient,
  loadVerifiedSpeechEngine,
  verifyLocalSpeechSetup,
  type VerifiedSpeechSetup,
} from './lib/local-speech-setup.ts';
import { neonTarget, type NeonTarget } from './lib/neon-targets.ts';
import { repoRoot } from './lib/node-tools.ts';
import {
  describePregenError,
  formatPregenItemLine,
  formatPregenScanLine,
  formatPregenSummary,
  parsePregenerateVocabularyAudioArgs,
  pregenerateVocabularyAudioUsage,
  VocabularyAudioPregenCommandError,
  type PregenerateVocabularyAudioCommand,
} from './lib/vocabulary-audio-pregen-cli.ts';
import {
  createLocalSpeechItemSynthesizer,
  drizzleVocabularyAudioStore,
  pregenerateVocabularyAudio,
  type SpeechItemSynthesizerLoader,
} from './lib/vocabulary-audio-pregen.ts';

const targetsConfigFile = path.join(repoRoot, 'scripts', 'neon-targets.json');
const makeError = (message: string) => new VocabularyAudioPregenCommandError(message);

function createDryRunStorage(): ObjectStorage {
  const reject = async (): Promise<never> => {
    throw makeError('Storage must not be called in --dry-run mode.');
  };
  return { putObject: reject, deleteObject: reject };
}

function parseCli(): { command: PregenerateVocabularyAudioCommand; target: NeonTarget } {
  const targets = readNeonTargetsFile(targetsConfigFile, makeError);
  const command = parsePregenerateVocabularyAudioArgs(process.argv.slice(2), targets);
  return { command, target: neonTarget(targets, command.target) };
}

async function prepareRuntime(command: PregenerateVocabularyAudioCommand, target: NeonTarget) {
  const neonCliVersion = process.env.NEON_CLI_VERSION;
  let speechSetup: VerifiedSpeechSetup | undefined;
  if (!command.dryRun) {
    speechSetup = await verifyLocalSpeechSetup(
      { lameBin: command.lameBin, config: speechConfig },
      makeError,
    );
  }

  const connectionString = await fetchNeonDatabaseUrl(
    neonCliVersion,
    target,
    command.target,
    makeError,
  );

  if (command.dryRun) {
    console.log(`Resolved target ${command.target} via Neon CLI (database, dry-run).`);
    const loadSynthesizer: SpeechItemSynthesizerLoader = async () => {
      throw makeError('Synthesizer must not be called in --dry-run mode.');
    };
    return { connectionString, storage: createDryRunStorage(), loadSynthesizer };
  }

  const storage = await fetchNeonStorageClient(neonCliVersion, target, command.target, makeError);
  const setup = speechSetup!;
  console.log(`Resolved target ${command.target} via Neon CLI (database + storage).`);
  console.log(`MP3 encoder: ${setup.encoder.description}.`);

  const loadSynthesizer: SpeechItemSynthesizerLoader = async () => {
    const engine = await loadVerifiedSpeechEngine(setup, makeError, speechConfig);
    console.log(
      `Loaded ${setup.model.name} model from ${path.relative(repoRoot, setup.modelDir)}.`,
    );
    return createLocalSpeechItemSynthesizer(engine, setup.encoder.encoder);
  };

  return { connectionString, storage, loadSynthesizer };
}

let parsed: { command: PregenerateVocabularyAudioCommand; target: NeonTarget };
try {
  parsed = parseCli();
} catch (error) {
  console.error(describePregenError(error));
  console.error(pregenerateVocabularyAudioUsage);
  process.exit(1);
}

let runtime: Awaited<ReturnType<typeof prepareRuntime>>;
try {
  runtime = await prepareRuntime(parsed.command, parsed.target);
} catch (error) {
  console.error(describePregenError(error));
  process.exit(1);
}

const { database, client } = createDatabase(runtime.connectionString, {
  max: 1,
  applicationName: 'vexto-pregenerate-vocabulary-audio',
});

try {
  const summary = await pregenerateVocabularyAudio({
    store: drizzleVocabularyAudioStore(database),
    storage: runtime.storage,
    loadSynthesizer: runtime.loadSynthesizer,
    dryRun: parsed.command.dryRun,
    onScan: (scan) => {
      console.log(formatPregenScanLine(scan));
    },
    onProgress: (event) => {
      console.log(formatPregenItemLine(event));
    },
  });
  console.log(formatPregenSummary(summary));
  process.exitCode = summary.failed > 0 || summary.skippedInvalid > 0 ? 1 : 0;
} catch (error) {
  console.error(describePregenError(error));
  process.exitCode = 1;
} finally {
  await client.end({ timeout: 5 }).catch(() => undefined);
}
