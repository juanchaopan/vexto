// Read-only lookup of target vocabulary cards in staging/production via neonctl.
// Never prints the connection string or user emails.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import {
  connectionStringArgs,
  neonTarget,
  parseNeonTargets,
  readConnectionString,
} from '../../scripts/lib/neon-targets.ts';
import { pnpmSecretOutput, repoRoot } from '../../scripts/lib/node-tools.ts';

const targetName = process.argv[2] ?? 'staging';
const searchTerms = process.argv.slice(3);
const terms = searchTerms.length > 0 ? searchTerms : ['phishing', 'obligation'];

const configFile = path.join(repoRoot, 'scripts', 'neon-targets.json');
const target = neonTarget(parseNeonTargets(readFileSync(configFile, 'utf8')), targetName);
const neonCliVersion = process.env.NEON_CLI_VERSION ?? '9.9.3';
const cliArgs = connectionStringArgs(neonCliVersion, target);

const connectionString = readConnectionString(await pnpmSecretOutput(cliArgs));
const sql = postgres(connectionString, {
  max: 1,
  onnotice: () => {},
  connection: { application_name: 'vexto-spike-50' },
});

try {
  for (const term of terms) {
    const rows = await sql`
      select lemma, lemma_key, pos, accepted_forms
      from vocabulary_cards
      where lower(lemma) like ${`%${term.toLowerCase()}%`}
      order by lemma asc
      limit 20
    `;
    console.log(`=== Query "${term}" (${rows.length} rows) ===`);
    for (const row of rows) {
      console.log(
        JSON.stringify({
          lemma: row.lemma,
          lemmaKey: row.lemma_key,
          pos: row.pos,
          acceptedForms: row.accepted_forms,
        }),
      );
    }
  }
} finally {
  await sql.end({ timeout: 5 }).catch(() => undefined);
}
