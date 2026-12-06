// Imports structured local JSON vocabulary cards into one active member's vocabulary in a target
// environment's database (.docs/design/interfaces.md, task import-vocabulary).
// Usage:
//   node scripts/import-vocabulary.ts --input <path> --target <target> --email <email>
//     [--skip-modes <modes>] [--dry-run]
//
// Reads NEON_CLI_VERSION from the environment and target settings from scripts/neon-targets.json.
// The PostgreSQL connection string comes from `neonctl` stdout into process memory only: it is
// never printed, written to disk, placed in environment variables, or passed on any command line.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import {
  connectionStringArgs,
  neonTarget,
  parseNeonTargets,
  readConnectionString,
  type NeonTarget,
  type NeonTargets,
} from './lib/neon-targets.ts';
import { pnpmSecretOutput, repoRoot } from './lib/node-tools.ts';
import {
  describeVocabularyImportError,
  formatVocabularyImportItemLine,
  formatVocabularyImportSummary,
  importVocabularyUsage,
  parseImportVocabularyArgs,
  VocabularyImportCommandError,
  type ImportVocabularyCommand,
} from './lib/vocabulary-import-cli.ts';
import { importLocalVocabulary, postgresVocabularyDatabase } from './lib/vocabulary-import.ts';

const targetsConfigFile = path.join(repoRoot, 'scripts', 'neon-targets.json');

async function fetchDatabaseUrl(
  neonCliVersion: string | undefined,
  target: NeonTarget,
  targetName: string,
): Promise<string> {
  let args: string[];
  try {
    args = connectionStringArgs(neonCliVersion, target);
  } catch (error) {
    throw new VocabularyImportCommandError(
      error instanceof Error ? error.message : 'NEON_CLI_VERSION is invalid.',
    );
  }
  try {
    return readConnectionString(await pnpmSecretOutput(args));
  } catch {
    throw new VocabularyImportCommandError(
      `The Neon CLI gave no connection string for ${targetName}. Check that it is logged in ` +
        `(pnpm dlx neonctl@${neonCliVersion} auth) and that scripts/neon-targets.json names the right project, branch and database.`,
    );
  }
}

function loadCommandAndTargets(): { command: ImportVocabularyCommand; targets: NeonTargets } {
  let targets: NeonTargets;
  try {
    targets = parseNeonTargets(readFileSync(targetsConfigFile, 'utf8'));
  } catch (error) {
    throw new VocabularyImportCommandError(
      error instanceof Error ? error.message : 'scripts/neon-targets.json could not be read.',
    );
  }
  const command = parseImportVocabularyArgs(process.argv.slice(2), targets);
  return { command, targets };
}

let command: ImportVocabularyCommand;
let targets: NeonTargets;
try {
  ({ command, targets } = loadCommandAndTargets());
} catch (error) {
  console.error(describeVocabularyImportError(error));
  console.error(importVocabularyUsage);
  process.exit(1);
}

const neonCliVersion = process.env.NEON_CLI_VERSION;
const target = neonTarget(targets, command.target);

let connectionString: string;
try {
  connectionString = await fetchDatabaseUrl(neonCliVersion, target, command.target);
  console.log(
    `Resolved target ${command.target} via Neon CLI (database${command.dryRun ? ', dry-run' : ''}).`,
  );
} catch (error) {
  console.error(describeVocabularyImportError(error));
  process.exit(1);
}

const sql = postgres(connectionString, {
  max: 1,
  onnotice: () => {},
  connection: { application_name: 'vexto-import-vocabulary' },
});

try {
  const summary = await importLocalVocabulary({
    inputPath: command.inputPath,
    email: command.email,
    skipModes: command.skipModes,
    dryRun: command.dryRun,
    database: postgresVocabularyDatabase(sql),
    onMemberVerified: () => {
      console.log('Verified active member in target database.');
    },
    onProgress: (event) => {
      console.log(formatVocabularyImportItemLine(event, command.dryRun));
    },
  });
  console.log(formatVocabularyImportSummary(summary));
  process.exitCode = summary.failed > 0 || summary.skippedInvalid > 0 ? 1 : 0;
} catch (error) {
  console.error(describeVocabularyImportError(error));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => undefined);
}
