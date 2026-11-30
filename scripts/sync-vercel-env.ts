// Copies the runtime values the web application reads (webValues in scripts/lib/runtime-env.ts)
// from a GitHub environment into the Production environment of the target's Vercel project,
// overwriting what Vercel holds, so the GitHub environment stays the only place the values are
// kept. Secrets are stored as Sensitive, variables as plain values. A name with no value in the
// GitHub environment is skipped and keeps whatever Vercel has, so a target can be set up one
// value at a time.
//
// Usage: node scripts/sync-vercel-env.ts [--dry-run]
// Reads from its environment:
//   each listed name          the value, from the environment's secret or variable of that name
//   <name>_STORED_AS_VARIABLE true when a secret's name is also set as a variable
//   <name>_STORED_AS_SECRET   true when a variable's name is also set as a secret
//   VERCEL_CLI_VERSION        Vercel CLI version run through pnpm dlx
//   VERCEL_TOKEN, VERCEL_ORG_ID, VERCEL_PROJECT_ID  the token, team and project; the sync reads
//                             the project's variables with them, and the Vercel CLI reads them too
// The sync step of .github/workflows/deploy-target.yml sets these. Before anything is written,
// the sync reads the project's variables once (names, environments and whether an integration
// manages each, never the values); a value under the wrong kind, a name the step does not pass,
// a failed read, or a name an integration manages in Production stops it with nothing written.
// --dry-run makes the same checks and prints what would be written, by name and kind only.
//
// Each value reaches `vercel env add` on standard input and never on a command line. The runtime
// values and their flags are removed from the CLI's environment, so the CLI sees no other value.
import { cliEnv, planSync, webValues } from './lib/runtime-env.ts';
import { runPnpm } from './lib/node-tools.ts';
import { readProjectEnv, syncVercelEnv } from './lib/vercel-project-env.ts';

const dryRun = process.argv.slice(2).includes('--dry-run');
const cliVersion = process.env.VERCEL_CLI_VERSION ?? '';

if (!dryRun && !/^\d+\.\d+\.\d+$/.test(cliVersion)) {
  console.error('VERCEL_CLI_VERSION must be a version such as 1.2.3.');
  process.exit(1);
}

const env = cliEnv(process.env, webValues);

process.exitCode = await syncVercelEnv({
  plan: planSync(process.env, webValues),
  dryRun,
  readProjectEnv: () => readProjectEnv(process.env),
  write: (args, input) => runPnpm(['dlx', `vercel@${cliVersion}`, ...args], { env, input }),
});
